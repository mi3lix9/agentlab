import { memo, useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react';
import { Navigate, useNavigate, useParams, useSearchParams } from 'react-router';
import { ApiError } from '@/shared/api/client';
import {
  useDocketAct,
  useDocketBoard,
  useDocketBoards,
  useDocketClosed,
  useDocketInbox,
  useDocketSearch,
  usePrefetchBoard,
} from '@/features/docket/api/docket';
import type {
  Actor as DocketActor,
  Board as DocketBoard,
  Boards as DocketBoards,
  BoardSummary as DocketBoardSummary,
  IssueCard as DocketCard,
} from '@agentlab/core/docket';
import {
  ALL_ISSUES,
  actorKey,
  bulkShown,
  columnCards,
  filtersOn,
  groupCards,
  IDENTIFIER,
  matches,
  MINE,
  moveCard,
  headerCounts,
  headerLine,
  homeBoard,
  myAgent,
  MY_ISSUES,
  NO_FILTERS,
  orderStatuses,
  placeOf,
  resyncLine,
  roleAtLeast,
  sameFilters,
  savedFilters,
  stepFocus,
  targetsOf,
  viewFilters,
  withOlder,
  type BulkValues,
  type Filters,
} from '@/features/docket/utils/docket';
import { keepBoard, lastBoard, useDisplay, usePref } from '@/features/docket/utils/docketPrefs';
import { selectRange, toggleIn } from '@/shared/utils/selection';
import { useFeedback } from '@/shared/hooks/feedback';
import { plural } from '@/shared/utils/format';
import { agentRunning, handOff, handOffAll, todoSections } from '@/features/docket/utils/todo';
import {
  useEvent,
  useWide,
  useNow,
  BarButton,
  captureFlip,
  ChipMenu,
  GlyphTile,
  Inline,
  Screen,
  SelectionBar,
  ToggleChip,
  StatusPart,
  press,
  say,
  type RowAction,
  Button,
  EmptyState,
  Group,
  Icon,
  revealRow,
  Row,
  SearchField,
  SkeletonRows,
  Status,
} from '@agentlab/ui';
import { DeskBoard, PhoneBoard, type BoardProps } from '@/features/docket/components/IssueBoard';
import { IssueList } from '@/features/docket/components/IssueList';
import { TodoList } from '@/features/docket/components/TodoList';
import { useShell, type IssuePreset } from '@/shared/hooks/shell';
import IssuePage, { Decision } from './Issue';
import { ImportLinear } from './ImportLinear';
import { MoveIssues, moveTargets, PropSheet, useStopFirst, type PickKind } from './picks';
import {
  BoardSwitch,
  CommandBar,
  commands,
  GROUPS,
  InboxSheet,
  kindLine,
  LayoutPicker,
  NewBoard,
  SaveView,
  scopeOf,
  Shortcuts,
  SORTS,
  ViewOptions,
  VIEWS,
  welcomeText,
  type Kind,
} from './sheets';
import { NoBoards, OtherBoards } from './NoBoards';
import { ArchivedSheet, DeleteBoard, doomedOf, useArchiveBoard, type Doomed } from './BoardEnds';

// Docket's board: its issues as To do, a board or a list, filtered by a view, with Linear's keys on a desktop and a
// selection bar for the picked ones. An issue opens as its own page; the board's settings are pages too.

const Todo = memo(TodoList);
const List = memo(IssueList);
const Desk = memo(DeskBoard);
const Phone = memo(PhoneBoard);

const typing = (el: EventTarget | null) =>
  el instanceof HTMLElement && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
// a dialog still fading out after a pick does not hold the keys back
const dialogOpen = () => !!document.querySelector('[role="dialog"][data-open]:not([data-ending-style])');

// Linear's keys for a property of the selected issues, or the focused one (M, v1's move, is S)
const KEY_PICKS: Partial<Record<string, PickKind>> = {
  s: 'status',
  m: 'status',
  p: 'priority',
  a: 'assignee',
  l: 'labels',
};

/** The view picked: Assigned to me, All, or a saved one. */
const viewList = (saved: DocketBoard['views']) => [
  { id: MY_ISSUES, name: 'Assigned to me' },
  { id: ALL_ISSUES, name: 'All' },
  ...saved.map((v) => ({ id: v.id, name: v.shared ? `${v.name} (shared)` : v.name })),
];

/** /docket (the last board), /docket/ENG (a board) or /docket/ENG-12 (an issue, its own page). A push's ?issue= and
 * an old ?inbox=1 still open what they named. */
export default function DocketPage() {
  const { ref = '' } = useParams();
  const [search, setSearch] = useSearchParams();
  const navigate = useNavigate();
  const boards = useDocketBoards();
  const issue = search.get('issue');
  usePrefetchBoard(ref.toUpperCase() || lastBoard());
  if (issue) return <Navigate to={`/docket/${issue.toUpperCase()}`} replace />;
  if (IDENTIFIER.test(ref)) return <IssuePage />;
  const all = boards.data;
  const known = all && homeBoard(all.boards, lastBoard());
  const key = ref.toUpperCase() || known?.key || '';
  const importing = search.get('import') === 'linear';
  const drop = (name: string) => {
    setSearch(
      (s) => {
        s.delete(name);
        return s;
      },
      { replace: true },
    );
  };
  return (
    <>
      {!all ? (
        <Screen title="Docket">
          {boards.error ? (
            <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can't read your boards">
              {boards.error.message}
            </EmptyState>
          ) : (
            <SkeletonRows count={8} />
          )}
        </Screen>
      ) : !key ? (
        <NoBoards
          all={all}
          making={search.get('new') === 'board'}
          onMade={() => {
            drop('new');
          }}
        />
      ) : (
        <BoardPage
          key={key}
          boardKey={key}
          all={all}
          inbox={search.get('inbox') === '1'}
          making={search.get('new') === 'board'}
          onMade={() => {
            drop('new');
          }}
        />
      )}
      {/* here, not on a board: the page under it turns into the new board while the import runs */}
      {importing && (
        <ImportLinear
          onClose={(board) => {
            if (board) void navigate(`/docket/${board}`);
            else drop('import');
          }}
        />
      )}
    </>
  );
}

function BoardPage({
  boardKey,
  all,
  inbox,
  making,
  onMade,
}: {
  boardKey: string;
  all: DocketBoards;
  inbox: boolean;
  making: boolean;
  onMade: () => void;
}) {
  const query = useDocketBoard(boardKey);
  useEffect(() => {
    if (query.data) keepBoard(query.data.board.key);
  }, [query.data]);
  // the closed issues older than the board's window, paged in on asking
  const [paging, setPaging] = useState(false);
  const pages = useDocketClosed(boardKey, query.data?.closed.next ?? '', paging);
  const loaded = useMemo(() => pages.data?.pages.flatMap((p) => p.issues) ?? [], [pages.data]);
  const d = useMemo(() => query.data && withOlder(query.data, loaded), [query.data, loaded]);
  const pageError = pages.error?.message;
  useEffect(() => {
    if (pageError) say(pageError, { bad: true, id: 'older-closed' });
  }, [pageError]);
  if (d) {
    const older: Older = {
      count: d.closed.older,
      shown: loaded.length,
      more: !paging || pages.isFetching || pages.hasNextPage || pages.isError,
      loading: pages.isFetching,
      // with no page yet (the first one failed), asks for the first again
      onMore: () => {
        if (!paging) setPaging(true);
        else if (!pages.data) void pages.refetch();
        else void pages.fetchNextPage();
      },
    };
    return <BoardView d={d} older={older} all={all} inbox={inbox} making={making} onMade={onMade} />;
  }
  const missing = query.error instanceof ApiError && query.error.status === 404;
  return (
    <Screen title={all.boards.find((b) => b.key === boardKey)?.name ?? 'Docket'}>
      {query.error ? (
        <EmptyState
          icon={<Icon name={missing ? 'key' : 'alert'} />}
          tone="warn"
          title={missing ? `No board ${boardKey} for you` : "Can't open this board"}
        >
          {missing ? 'It does not exist, or it is not shared with you: its owners add people.' : query.error.message}
        </EmptyState>
      ) : (
        <SkeletonRows count={8} />
      )}
    </Screen>
  );
}

/** The board's closed issues older than its window: how many, how many are paged in, and the next page. */
interface Older {
  count: number;
  shown: number;
  more: boolean;
  loading: boolean;
  onMore: () => void;
}

const CLOSED_PAGE = 50;

/** The row under a board or list that pages in its older closed issues, 50 at a time. */
function OlderClosed({ older }: { older: Older }) {
  const rest = Math.max(0, older.count - older.shown);
  const next = Math.min(CLOSED_PAGE, rest);
  return (
    <Group>
      <Row
        icon={<GlyphTile icon="archive" />}
        title={plural(older.count, 'older closed issue')}
        detail={
          !older.shown
            ? 'Closed over two weeks ago'
            : rest && older.more
              ? `${older.shown} shown, ${rest} more`
              : 'All shown'
        }
        trailing={
          older.more && rest > 0 ? (
            <Button variant="gray" size="sm" disabled={older.loading} onClick={older.onMore}>
              {older.loading ? 'Loading…' : older.shown ? `Show ${next} more` : `Show ${next}`}
            </Button>
          ) : undefined
        }
      />
    </Group>
  );
}

/** `value` once it has held still for `ms`. */
function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => {
      setSettled(value);
    }, ms);
    return () => {
      clearTimeout(t);
    };
  }, [value, ms]);
  return settled;
}

/** The latest value in a ref, for a listener added once. */
function useLatest<T>(value: T) {
  const [ref] = useState(() => ({ current: value }));
  useEffect(() => {
    ref.current = value;
  });
  return ref;
}

function BoardView({
  d,
  older,
  all,
  inbox,
  making,
  onMade,
}: {
  d: DocketBoard;
  older: Older;
  all: DocketBoards;
  inbox: boolean;
  making: boolean;
  onMade: () => void;
}) {
  const wide = useWide();
  // the past week Done and To do show; cards keep their own times, so a tick draws none of them
  const now = useNow(600_000);
  const navigate = useNavigate();
  const { newIssue, picking: barUp } = useShell();
  const key = d.board.key;
  const act = useDocketAct(key);
  const { undoable, confirm } = useFeedback();
  const stopFirst = useStopFirst(d);
  const canEdit = roleAtLeast(d.board.role, 'member');
  const canOwn = d.board.role === 'owner';
  const unread = useDocketInbox().data?.unread ?? 0;
  // a phone opens on the person's To do; a desktop has room for the board
  const [view, setView] = usePref('view', VIEWS, wide ? 'board' : 'todo');
  const [group, setGroup] = usePref('group', GROUPS, 'status');
  const [sort, setSort] = usePref('sort', SORTS, 'manual');
  const [canceled, setCanceled] = usePref('canceled', ['hide', 'show'] as const, 'hide');
  // the issues follow a change in the background: the control that made it moves first
  const shownView = useDeferredValue(view);
  const shownGroup = useDeferredValue(group);
  const shownSort = useDeferredValue(sort);
  const shownCanceled = useDeferredValue(canceled);
  const ordered = useMemo(() => orderStatuses(d.statuses), [d.statuses]);
  const statuses = useMemo(
    () => ordered.filter((s) => s.type !== 'canceled' || shownCanceled === 'show'),
    [ordered, shownCanceled],
  );
  const workingId = ordered.find((s) => s.role === 'working')?.id ?? '';
  const [column, setColumn] = useState<string>(() =>
    d.issues.some((c) => c.status === workingId)
      ? workingId
      : (ordered.find((s) => s.role === 'ready')?.id ?? ordered[0]?.id ?? ''),
  );
  const views = d.views;
  const [viewId, setViewId] = usePref(
    `saved-view.${key}`,
    useMemo(() => viewList(views).map((v) => v.id), [views]),
    MY_ISSUES,
  );
  const viewOf = (id: string) => views.find((v) => v.id === id);
  const filtersOfView = (id: string) =>
    id === MY_ISSUES ? MINE : id === ALL_ISSUES ? NO_FILTERS : viewFilters(viewOf(id)?.filters);
  const [filters, setFilters] = useState<Filters>(() => filtersOfView(viewId));
  const pickView = (id: string) => {
    setViewId(id);
    setFilters(filtersOfView(id));
    const v = viewOf(id);
    if (v?.layout) setView(v.layout);
    const g = GROUPS.find((x) => x === v?.group);
    if (g) setGroup(g);
    const s = SORTS.find((x) => x === v?.sort);
    if (s) setSort(s);
  };
  const listOrBoard = view === 'board' ? 'board' : 'list';
  const [savingView, setSavingView] = useState(false);
  const saveView = async (name: string, shared: boolean, id?: string) => {
    const reply = await act('save-view', {
      board: key,
      view: { ...(id ? { id } : {}), name, shared, filters: savedFilters(filters), group, sort, layout: listOrBoard },
    });
    if (!reply) return;
    setSavingView(false);
    if (id) setViewId(id);
  };
  const [inboxOpen, setInboxOpen] = useState(inbox);
  const [helping, setHelping] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [doomed, setDoomed] = useState<Doomed | null>(null);
  const archiveBoard = useArchiveBoard();
  const [newBoard, setNewBoard] = useState<Kind | null>(making ? 'team' : null);
  const [options, setOptions] = useState(false);
  const [searching, setSearching] = useState(false);
  const [display, setDisplay] = useDisplay();
  const failed = useMemo(() => new Set(d.jobs.filter((j) => j.job.state === 'failed').map((j) => j.issue)), [d.jobs]);
  // the agents stat narrows the board to the issues agents run right now
  const [runningOnly, setRunningOnly] = useState(false);
  const running = useMemo(() => {
    const byId = new Map(d.statuses.map((s) => [s.id, s]));
    const failedJob = { title: '', failedReason: null, state: 'failed' as const };
    return new Set(
      d.issues
        .filter((c) => agentRunning(c, byId.get(c.status), failed.has(c.id) ? failedJob : undefined))
        .map((c) => c.id),
    );
  }, [d.issues, d.statuses, failed]);
  const shownFilters = useDeferredValue(filters);
  const shownRunning = useDeferredValue(runningOnly);
  const shownDisplay = useDeferredValue(display);
  const shownStatuses = useMemo(() => new Set(statuses.map((s) => s.id)), [statuses]);
  // the words in descriptions and comments, asked of Docket once typing pauses; the found ones join the title matches
  const words = shownFilters.q.trim().toLowerCase();
  const asked = useDebounced(words, 250);
  const searched = useDocketSearch(d.board.id, asked).data?.ids;
  const found = useMemo(() => new Set(asked === words ? searched : []), [searched, asked, words]);
  const cards = useMemo(
    () =>
      d.issues.filter(
        (c) =>
          shownStatuses.has(c.status) && matches(c, shownFilters, d.me, found) && (!shownRunning || running.has(c.id)),
      ),
    [d.issues, shownStatuses, shownFilters, d.me, shownRunning, running, found],
  );
  const hiddenCanceled = useMemo(
    () => d.issues.filter((c) => !shownStatuses.has(c.status) && matches(c, shownFilters, d.me, found)).length,
    [d.issues, shownStatuses, shownFilters, d.me, found],
  );
  const filtered = filtersOn(shownFilters) > 0 || !!shownFilters.q.trim() || shownRunning;
  const statusName = (id: string) => d.statuses.find((s) => s.id === id)?.name ?? id;
  const create = useCallback(
    (preset: IssuePreset = {}) => {
      newIssue({ ...preset, board: key });
    },
    [newIssue, key],
  );

  const move = async (id: string, to: string, before: string | null) => {
    const from = placeOf(d.issues, id);
    if (!from) return;
    const reply = await act(
      'move-issue',
      { issue: id, status: to, ...(before ? { before } : {}) },
      { shown: (x) => ({ ...x, issues: moveCard(x.issues, id, to, before, Date.now()) }), quiet: true },
    );
    if (!reply) return;
    undoable(`Moved to ${statusName(to)}.`, Date.now() + 5000, async () => {
      const back = await act(
        'move-issue',
        { issue: id, status: from.status, ...(from.before ? { before: from.before } : {}) },
        {
          shown: (x) => ({ ...x, issues: moveCard(x.issues, id, from.status, from.before, Date.now()) }),
          quiet: true,
          rethrow: true,
        },
      );
      return back ? `Put back in ${statusName(from.status)}.` : 'Put back.';
    });
  };

  // the order the cards show in, for j and k
  const shownOrder = (): string[] => {
    if (shownView === 'todo')
      return todoSections(cards, d.statuses, d.me, failed, now).flatMap((s) => s.cards.map((c) => c.id));
    if (shownView === 'list')
      return groupCards(cards, shownGroup, shownSort, statuses, d.me).flatMap((g) => g.cards.map((c) => c.id));
    if (!wide) return columnCards(cards, column).map((c) => c.id);
    return statuses.flatMap((s) => columnCards(cards, s.id).map((c) => c.id));
  };
  const focused = () => (document.activeElement?.closest('[data-card]') as HTMLElement | null)?.dataset.card ?? null;

  // what is selected (X, Shift, a long press, the row's box) and what a sheet or the bar changes
  const [selected, setSelected] = useState<string[]>([]);
  const [anchor, setAnchor] = useState<string | null>(null);
  const [picking, setPicking] = useState<{ kind: PickKind; ids: string[] } | null>(null);
  const [commanding, setCommanding] = useState(false);
  const shownIds = useMemo(() => new Set(cards.map((c) => c.id)), [cards]);
  const picked = useMemo(() => selected.filter((id) => shownIds.has(id)), [selected, shownIds]);
  const bar = canEdit && picked.length > 0;
  useEffect(() => {
    barUp(bar);
    return () => {
      barUp(false);
    };
  }, [bar, barUp]);
  const select = (id: string, shift: boolean) => {
    setSelected(shift ? selectRange(shownOrder(), picked, anchor, id) : toggleIn(picked, id));
    setAnchor(id);
  };
  const pick = (kind: PickKind, ids = targetsOf(picked, focused())) => {
    if (!ids.length || !canEdit) return;
    // a sheet opened while the last one still fades out would lose its focus to it and close: it waits that out
    if (!document.querySelector('[role="dialog"][data-ending-style]')) setPicking({ kind, ids });
    else
      setTimeout(() => {
        setPicking({ kind, ids });
      }, 300);
  };
  const bulk = async (ids: string[], values: BulkValues, quiet = false) => {
    if (
      !(await stopFirst(
        d.issues.filter((c) => ids.includes(c.id)),
        values,
      ))
    )
      return false;
    // a new status moves the cards: they slide there
    if (values.status) captureFlip();
    return act(
      'bulk',
      { issues: ids, values },
      { shown: (x) => ({ ...x, issues: bulkShown(x.issues, ids, values, Date.now()) }), quiet },
    );
  };
  const mine = myAgent(d);
  const assign = (card: DocketCard) =>
    bulk([card.id], { assignee: card.assignee?.kind === 'agent' ? null : { kind: 'agent', agent: mine } });
  // To do's hand-off: to the viewer's agent, out of Backlog into Ready so its run starts
  const handOffCard = (card: DocketCard) => {
    const values = handOff(card, d);
    return values && bulk([card.id], values);
  };
  const handOffMany = (ids: string[]) =>
    Promise.all(
      handOffAll(
        d.issues.filter((c) => ids.includes(c.id)),
        d,
      ).map((g) => bulk(g.ids, g.values)),
    );
  // I: assigned to the viewer, or off them when they all are already
  const assignMe = (ids: string[]) => {
    const me: DocketActor = { kind: 'person', email: d.me.email };
    const allMine = ids.every((id) => actorKey(d.issues.find((c) => c.id === id)?.assignee ?? null) === actorKey(me));
    return bulk(ids, { assignee: allMine ? null : me });
  };
  const [moving, setMoving] = useState<{ ids: string[]; to: DocketBoardSummary } | null>(null);
  // what Cmd+K acts on: the selection, else the issue under the cursor when it opened
  const [cursorIssue, setCursorIssue] = useState<string | null>(null);
  const targets = commanding ? d.issues.filter((c) => targetsOf(picked, cursorIssue).includes(c.id)) : [];
  const command = (here: string | null) => {
    setCursorIssue(here);
    setCommanding(true);
  };
  const archive = async (ids: string[]) => {
    const what = ids.length === 1 ? 'this issue' : `these ${ids.length} issues`;
    const linear = d.board.linear.state !== 'off' ? '; Linear keeps its copy' : '';
    if (!(await confirm(`Archive ${what}? It leaves the board${linear}.`, { action: 'Archive', danger: true }))) return;
    if (!(await bulk(ids, { archive: true }, true))) return;
    setSelected([]);
    const n = ids.length === 1 ? '' : ` ${ids.length} issues`;
    undoable(`Archived${n}.`, Date.now() + 6000, async () => {
      for (const id of ids) await act('unarchive-issue', { issue: id }, { quiet: true, rethrow: true });
      return `Unarchived${n}.`;
    });
  };

  const latest = useLatest({
    shownOrder,
    focused,
    picked,
    select,
    pick,
    assignMe,
    setSelected,
    setAnchor,
    create,
    setHelping,
    command,
    canEdit,
  });
  useEffect(() => {
    const focusCard = (id: string) => {
      const go = () => {
        (document.querySelector(`[data-open="${id}"]`)?.closest('a, button') as HTMLElement | null)?.focus();
        document.querySelector(`[data-card="${id}"]`)?.scrollIntoView({ block: 'nearest' });
      };
      // a long list draws the row once it has scrolled there
      if (document.querySelector(`[data-open="${id}"]`) || !revealRow(id)) go();
      else requestAnimationFrame(() => requestAnimationFrame(go));
    };
    // the issue under the pointer, which the property keys change when none is focused
    let hovered: string | null = null;
    const onHover = (e: MouseEvent) => {
      hovered = ((e.target as Element | null)?.closest('[data-card]') as HTMLElement | null)?.dataset.card ?? null;
    };
    const hoveredCard = () => (hovered && document.querySelector(`[data-card="${hovered}"]`) ? hovered : null);
    // Cmd+K is Docket's command bar here, before the hub's own palette hears it; Cmd+A selects every issue shown
    const onCommand = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || dialogOpen()) return;
      const k = e.key.toLowerCase();
      if (k === 'k') {
        e.preventDefault();
        e.stopImmediatePropagation();
        latest.current.command(latest.current.focused() ?? hoveredCard());
      } else if (k === 'a' && !e.shiftKey && !typing(e.target) && latest.current.canEdit) {
        e.preventDefault();
        latest.current.setSelected(latest.current.shownOrder());
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target) || dialogOpen()) return;
      const k = latest.current;
      const here = k.focused() ?? hoveredCard();
      const name = e.key.toLowerCase();
      const targets = targetsOf(k.picked, here);
      if (name === 'j' || name === 'k') {
        const next = stepFocus(k.shownOrder(), here, name === 'j' ? 1 : -1);
        if (!next) return;
        e.preventDefault();
        // Shift+J/K takes the cards passed over into the selection
        if (e.shiftKey && k.canEdit) {
          if (here && !k.picked.includes(here)) k.select(here, false);
          k.setSelected((s) => (s.includes(next) ? s : [...s, next]));
          k.setAnchor(next);
        }
        focusCard(next);
      } else if (name === 'x' && here && k.canEdit) {
        e.preventDefault();
        k.select(here, e.shiftKey);
      } else if (e.key === 'Escape' && k.picked.length) {
        k.setSelected([]);
      } else if (e.key === '?') {
        e.preventDefault();
        k.setHelping(true);
      } else if (name === 'c' && !e.shiftKey && k.canEdit) {
        e.preventDefault();
        k.create();
      } else if (e.shiftKey && (name === 'p' || name === 'e')) {
        if (!targets.length) return;
        e.preventDefault();
        k.pick(name === 'p' ? 'project' : 'estimate', targets);
      } else if (name === 'i' && !e.shiftKey && targets.length && k.canEdit) {
        e.preventDefault();
        void k.assignMe(targets);
      } else if (name in KEY_PICKS && !e.shiftKey) {
        const kind = KEY_PICKS[name];
        if (kind && targets.length) {
          e.preventDefault();
          k.pick(kind, targets);
        }
      } else if (e.key === '/') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setSearching(true);
        requestAnimationFrame(() =>
          document.querySelector<HTMLInputElement>('[data-docket-search] input, input[data-docket-search]')?.focus(),
        );
      }
    };
    window.addEventListener('keydown', onCommand, true);
    window.addEventListener('keydown', onKey);
    window.addEventListener('mouseover', onHover);
    return () => {
      window.removeEventListener('keydown', onCommand, true);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mouseover', onHover);
    };
  }, [latest]);

  // the rows' handlers keep their identity across renders, so a poll redraws only the rows that changed
  const onSelect = useEvent(select);
  const onMove = useEvent(move);
  const onOpen = useEvent((id: string) => {
    const card = d.issues.find((c) => c.id === id || c.identifier === id);
    void navigate(`/docket/${card?.identifier ?? id}`);
  });
  const onAssign = useEvent(assign);
  const onStatus = useEvent((c: DocketCard) => {
    pick('status', [c.id]);
  });
  const onHandOff = useEvent(handOffCard);
  const onDisplay = useEvent(setDisplay);
  const onShowOptions = useEvent(() => {
    setOptions(true);
  });
  const onCreate = useEvent(create);
  const answer = useEvent((card: DocketCard) => <Decision card={card} d={d} act={act} />);
  const props: BoardProps = {
    d,
    cards,
    statuses,
    now,
    filtered,
    selected: picked,
    onSelect: canEdit ? onSelect : undefined,
    onMove: canEdit ? onMove : undefined,
    onStatus: canEdit ? onStatus : undefined,
    onOpen,
    onAssign: canEdit && mine ? onAssign : undefined,
    onCreate: canEdit ? onCreate : undefined,
    display: shownDisplay,
    onDisplay,
    hidden: hiddenCanceled,
    onShowOptions,
  };
  const pickedCards = picking ? d.issues.filter((c) => picking.ids.includes(c.id)) : [];
  const settings = (page = '') => void navigate(`/docket/${key}/settings${page ? `/${page}` : ''}`);
  const team = d.board.kind === 'team';
  const viewChanged = !sameFilters(filters, filtersOfView(viewId));
  const nothingMine =
    viewId === MY_ISSUES &&
    sameFilters(shownFilters, MINE) &&
    !shownRunning &&
    cards.length === 0 &&
    shownView !== 'todo';
  const list = viewList(views);
  const own = viewOf(viewId);
  const filtersShown = filtersOn(filters) + (runningOnly ? 1 : 0);
  const more: RowAction[] = [
    {
      label: 'Boards…',
      icon: 'board',
      onSelect: () => {
        setSwitching(true);
      },
    },
    {
      label: unread ? `Inbox, ${unread} new` : 'Inbox',
      icon: 'bell',
      onSelect: () => {
        setInboxOpen(true);
      },
    },
    {
      label: 'Command bar',
      icon: 'command',
      onSelect: () => {
        command(null);
      },
    },
    {
      label: 'Keyboard shortcuts',
      icon: 'keyboardDown',
      onSelect: () => {
        setHelping(true);
      },
    },
    ...(team
      ? [
          {
            label: 'Members',
            icon: 'people',
            onSelect: () => {
              settings('members');
            },
          },
        ]
      : []),
    {
      label: 'Board settings',
      icon: 'gear',
      onSelect: () => {
        settings();
      },
    },
    ...(own && viewChanged
      ? [
          {
            label: 'Update the view with these filters',
            icon: 'check',
            onSelect: () => void saveView(own.name, own.shared, own.id),
          },
        ]
      : []),
    ...(own
      ? [
          {
            label: `Remove the view ${own.name}`,
            icon: 'trash',
            danger: true,
            onSelect: () =>
              void act('delete-view', { board: key, view: own.id }).then((r) => {
                if (r) pickView(MY_ISSUES);
              }),
          },
        ]
      : []),
    ...(canOwn
      ? [
          {
            label: 'Archive board…',
            icon: 'archive',
            danger: true,
            onSelect: () => void archiveBoard(d.board),
          },
          {
            label: 'Delete board…',
            icon: 'trash',
            danger: true,
            onSelect: () => {
              setDoomed(doomedOf(d));
            },
          },
        ]
      : []),
  ];
  // To do lists only the person's own issues out of the filtered ones: the header counts what the layout lists
  const listed =
    shownView === 'todo' ? todoSections(cards, d.statuses, d.me, failed, now).flatMap((s) => s.cards) : cards;
  const counts = headerCounts(d.issues, listed, d.statuses);
  const needs = d.issues.filter((c) => c.waitsOn === 'you').length;
  const resyncing = resyncLine(d.board.linear);

  return (
    <Screen
      title={d.board.name}
      width="wide"
      status={
        <>
          <span>{kindLine(d)}</span>
          {d.issues.length > 0 && <StatusPart>{headerLine(counts)}</StatusPart>}
          {running.size > 0 && (
            // a tap narrows the board to exactly those issues, by name
            <ToggleChip icon="bolt" on={runningOnly} onChange={setRunningOnly}>
              {plural(running.size, 'issue running', 'issues running')}
            </ToggleChip>
          )}
          {needs > 0 && (
            <Status tone="warn" toned>
              {`${needs} need${needs === 1 ? 's' : ''} you`}
            </Status>
          )}
          {resyncing && <span>{resyncing}</span>}
        </>
      }
      actions={
        <>
          <BarButton
            icon="bell"
            label={unread ? `Inbox, ${unread} new` : 'Inbox'}
            onClick={() => {
              setInboxOpen(true);
            }}
          />
          {canEdit && d.issues.length > 0 && (
            <BarButton
              icon="plus"
              label="New issue"
              perf="open-sheet"
              onClick={() => {
                create();
              }}
            />
          )}
        </>
      }
      menu={more}
    >
      {!canEdit && (
        <Group>
          <Row
            icon={<GlyphTile icon="eye" tone="info" />}
            title="You can read this board"
            detail="You can comment and @mention here. An owner can make you a member."
            wrap
          />
        </Group>
      )}
      {d.board.linear.state === 'error' && (
        <Group>
          <Row
            icon={<GlyphTile icon="alert" tone="bad" />}
            title="Linear is not syncing"
            detail={d.board.linear.note}
            wrap
            chevron={canOwn}
            render={
              canOwn
                ? press(() => {
                    settings('linear');
                  })
                : undefined
            }
          />
        </Group>
      )}
      {d.issues.length === 0 && d.closed.older === 0 ? (
        <EmptyState
          icon={<Icon name="board" />}
          title="No issues yet"
          action={
            (canEdit || (canOwn && team)) && (
              <Inline gap="sm" justify="center">
                {canEdit && (
                  <Button
                    variant="filled"
                    onClick={() => {
                      create();
                    }}
                  >
                    New issue
                  </Button>
                )}
                {canOwn && team && (
                  <Button
                    variant="gray"
                    onClick={() => {
                      settings('members');
                    }}
                  >
                    Add people
                  </Button>
                )}
              </Inline>
            )
          }
        >
          {welcomeText(canEdit)}
        </EmptyState>
      ) : (
        <>
          <Inline gap="sm" justify="between">
            <ChipMenu
              label="View"
              icon="library"
              value={list.find((v) => v.id === viewId)?.id ?? MY_ISSUES}
              options={list.map((v) => ({ value: v.id, label: v.name }))}
              onChange={(id) => {
                setRunningOnly(false);
                pickView(id);
              }}
            />
            <Inline gap="sm">
              {wide && <LayoutPicker value={view} onChange={setView} />}
              <Button
                variant="circle"
                aria-label="Search issues"
                onClick={() => {
                  setSearching((s) => !s || !!filters.q);
                }}
              >
                <Icon name="search" />
              </Button>
              <Button
                variant="circle"
                aria-label={filtersShown ? `Filter and display, ${filtersShown} on` : 'Filter and display'}
                onClick={() => {
                  setOptions(true);
                }}
              >
                <Icon name="filter" />
              </Button>
            </Inline>
          </Inline>
          {(searching || !!filters.q) && (
            <SearchField
              aria-label="Search issues"
              placeholder="Search issues"
              data-docket-search
              value={filters.q}
              onChange={(e) => {
                setFilters({ ...filters, q: e.target.value });
              }}
            />
          )}
          {nothingMine ? (
            <EmptyState
              icon={<Icon name="person" />}
              title="Nothing assigned to you"
              action={
                <Button
                  variant="gray"
                  onClick={() => {
                    pickView(ALL_ISSUES);
                  }}
                >
                  Show all issues
                </Button>
              }
            >
              Issues on you or your agents show here.
            </EmptyState>
          ) : shownView === 'todo' ? (
            <Todo {...props} onHandOff={canEdit && mine ? onHandOff : undefined} answer={answer} />
          ) : shownView === 'list' ? (
            <List {...props} group={shownGroup} sort={shownSort} />
          ) : wide ? (
            <Desk {...props} />
          ) : (
            <Phone {...props} column={column} onColumn={setColumn} />
          )}
          {/* To do shows the past week's closed only: the older ones page into the board and the list */}
          {older.count > 0 && shownView !== 'todo' && !nothingMine && <OlderClosed older={older} />}
        </>
      )}
      <OtherBoards others={all.others} />
      <ViewOptions
        d={d}
        open={options}
        onOpenChange={setOptions}
        f={filters}
        onChange={setFilters}
        running={runningOnly}
        onRunning={setRunningOnly}
        onSave={
          filtered && viewChanged
            ? () => {
                setOptions(false);
                setTimeout(() => {
                  setSavingView(true);
                }, 0);
              }
            : undefined
        }
        view={view}
        onView={setView}
        group={group}
        sort={sort}
        onGroup={setGroup}
        onSort={setSort}
        canceled={canceled === 'show'}
        onCanceled={(show) => {
          setCanceled(show ? 'show' : 'hide');
        }}
        display={display}
        onDisplay={setDisplay}
      />
      <PropSheet
        d={d}
        kind={picking?.kind ?? null}
        cards={pickedCards}
        boards={all.boards}
        onChange={(values) => picking && bulk(picking.ids, values)}
        onClose={() => {
          setPicking(null);
        }}
        onOpen={(kind) => {
          if (picking) setPicking({ kind, ids: picking.ids });
        }}
        onArchive={() => picking && archive(picking.ids)}
        onHandOff={mine ? () => picking && handOffMany(picking.ids) : undefined}
        onMove={(to) => {
          if (picking) setMoving({ ids: picking.ids, to });
        }}
      />
      <MoveIssues
        d={d}
        cards={moving ? d.issues.filter((c) => moving.ids.includes(c.id)) : []}
        to={moving?.to ?? null}
        onDone={(moved) => {
          setMoving(null);
          if (moved) setSelected([]);
        }}
      />
      <SelectionBar
        count={canEdit ? picked.length : 0}
        label={plural(picked.length, 'issue')}
        onClear={() => {
          setSelected([]);
        }}
        actions={[
          {
            label: 'Status',
            icon: 'forward',
            keys: 'S',
            onPress: () => {
              pick('status', picked);
            },
          },
          {
            label: 'Assignee',
            icon: 'person',
            keys: 'A',
            onPress: () => {
              pick('assignee', picked);
            },
          },
          {
            label: 'Priority',
            icon: 'filter',
            keys: 'P',
            onPress: () => {
              pick('priority', picked);
            },
          },
          {
            label: 'Labels',
            icon: 'tag',
            keys: 'L',
            onPress: () => {
              pick('labels', picked);
            },
          },
          ...(mine ? [{ label: 'Hand off', icon: 'bot', onPress: () => handOffMany(picked) }] : []),
          ...(moveTargets(all.boards, key).length
            ? [
                {
                  label: 'Move',
                  icon: 'board',
                  onPress: () => {
                    pick('board', picked);
                  },
                },
              ]
            : []),
          { label: 'Archive', icon: 'archive', onPress: () => archive(picked) },
        ]}
      />
      <CommandBar
        open={commanding}
        onOpenChange={(o) => {
          setCommanding(o);
          if (!o) setCursorIssue(null);
        }}
        scope={canEdit ? scopeOf(targets) : ''}
        list={commands({
          d,
          all,
          canEdit,
          targets,
          views: list,
          layout: view,
          onPick: (kind) => {
            pick(
              kind,
              targets.map((c) => c.id),
            );
          },
          onBulk: (values) =>
            bulk(
              targets.map((c) => c.id),
              values,
            ),
          onHandOff: mine ? () => handOffMany(targets.map((c) => c.id)) : undefined,
          onArchive: () => archive(targets.map((c) => c.id)),
          onCreate: () => {
            create();
          },
          onLayout: setView,
          onView: pickView,
          onSaveView: () => {
            setSavingView(true);
          },
          onSettings: () => {
            settings();
          },
          onMembers: () => {
            settings('members');
          },
          onInbox: () => {
            setInboxOpen(true);
          },
          onShortcuts: () => {
            setHelping(true);
          },
          onSelectAll: () => {
            setSelected(shownOrder());
          },
        })}
      />
      <SaveView
        open={savingView}
        canShare={team && canEdit}
        onClose={() => {
          setSavingView(false);
        }}
        onSave={(name, shared) => saveView(name, shared)}
      />
      <Shortcuts
        open={helping}
        onClose={() => {
          setHelping(false);
        }}
      />
      <InboxSheet
        open={inboxOpen}
        onClose={() => {
          setInboxOpen(false);
        }}
        onBoard={(b) => {
          if (b === key) settings('members');
          else void navigate(`/docket/${b}`);
        }}
      />
      <BoardSwitch
        open={switching}
        onOpenChange={setSwitching}
        all={all}
        current={key}
        onNew={setNewBoard}
        onArchived={() => {
          setArchivedOpen(true);
        }}
      />
      <ArchivedSheet open={archivedOpen} onOpenChange={setArchivedOpen} archived={all.archived} />
      <DeleteBoard
        board={doomed}
        onClose={() => {
          setDoomed(null);
        }}
      />
      <NewBoard
        kind={newBoard}
        onClose={() => {
          setNewBoard(null);
          onMade();
        }}
      />
    </Screen>
  );
}
