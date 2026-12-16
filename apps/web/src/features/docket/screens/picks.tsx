import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDocketAct, useDocketBoard } from '@/features/docket/api/docket';
import type {
  Actor as DocketActor,
  Board as DocketBoard,
  BoardSummary as DocketBoardSummary,
  IssueCard as DocketCard,
} from '@agentlab/core/docket';
import {
  actorKey,
  addDays,
  estimateLabel,
  labelChange,
  myAgent,
  nextWeek,
  orderStatuses,
  PRIORITIES,
  PRIORITY_LABEL,
  sharedLabels,
  stopsRuns,
  ymd,
  type BulkValues,
} from '@/features/docket/utils/docket';
import { dayMonth, plural } from '@/shared/utils/format';
import { useFeedback } from '@/shared/hooks/feedback';
import {
  useNow,
  AgentMark,
  FormSheet,
  PersonMark,
  PickerSheet,
  TextField,
  type PickItem,
  Group,
  Icon,
  Row,
} from '@agentlab/ui';
import { LabelDot, PriorityIcon, StatusMark } from '@/features/docket/components/IssueMarks';
// Docket's property sheets over one issue or the picked ones: what they share is ticked. The keys S, P, A, L,
// Shift+P and Shift+E open them on a desktop; a row's menu or the selection bar on a phone.

/** Whether a change may go ahead: one taking the viewer's agent off an issue it works on asks "Stop the run?" first. */
export function useStopFirst(d: Pick<DocketBoard, 'me'>) {
  const { confirm } = useFeedback();
  const agents = d.me.agents;
  return useCallback(
    (cards: DocketCard[], values: BulkValues): Promise<boolean> => {
      const stopping = stopsRuns(cards, values, { agents });
      if (!stopping.length) return Promise.resolve(true);
      const [one] = stopping;
      const text =
        stopping.length === 1 && one
          ? `Stop the run? ${one.assigneeName || 'Your agent'} works on ${one.identifier}; taking it off stops its run.`
          : `Stop the runs? Your agent works on ${stopping.length} of them; taking it off stops their runs.`;
      return confirm(text, { action: 'Stop', danger: true });
    },
    [confirm, agents],
  );
}

export type PickKind =
  'status' | 'priority' | 'assignee' | 'labels' | 'estimate' | 'due' | 'project' | 'board' | 'more' | 'day';
export type BulkChange = (values: BulkValues) => unknown;

/** A person (round), or an agent (its mark). */
/** Who an issue is for, drawn as a mark: tiny inside a chip. */
export const actorMark = (a: DocketActor, name: string, tiny = false) =>
  a.kind === 'person' ? (
    <PersonMark name={name} size={tiny ? 'tiny' : undefined} />
  ) : (
    <AgentMark name={a.agent} size={tiny ? 'tiny' : 'small'} />
  );

const HAND_TO = '\u0000hand';

/** Whom an issue can be for, grouped as Linear's: the viewer and their agents first, then each other member's. */
export function assigneeItems(d: Pick<DocketBoard, 'assignable' | 'me' | 'members'>, handTo?: string): PickItem[] {
  const owners = new Map(d.members.map((m) => [m.email, m.name]));
  const groupOf = (owner: string) => (owner === d.me.email ? 'You and your agents' : (owners.get(owner) ?? owner));
  const mineFirst = [...d.assignable].toSorted(
    (a, b) => Number(b.owner === d.me.email) - Number(a.owner === d.me.email),
  );
  return [
    ...(handTo ? [{ value: HAND_TO, label: handTo, icon: <Icon name="bot" /> }] : []),
    { value: '', label: 'No assignee', icon: <Icon name="person" /> },
    ...mineFirst.map((a) => ({
      value: actorKey(a.assignee),
      label: a.assignee.kind === 'person' && a.assignee.email === d.me.email ? `Me (${a.name})` : a.name,
      icon: actorMark(a.assignee, a.name),
      hint: a.handle ? `@${a.handle}` : undefined,
      keywords: [a.handle, ...(a.owner === d.me.email ? ['me'] : [])].filter(Boolean),
      group: groupOf(a.owner),
    })),
  ];
}

/** The boards issues can move to: the viewer's others they can add to. */
export const moveTargets = (boards: DocketBoardSummary[], here: string) =>
  boards.filter((b) => b.key !== here && b.role !== 'viewer');

/** What moving `cards` to `to` asks first: where each status lands, who newly sees them, and Linear's link. */
export function moveQuestion(
  d: Pick<DocketBoard, 'board' | 'statuses'>,
  cards: Pick<DocketCard, 'status'>[],
  to: Pick<DocketBoardSummary, 'name' | 'kind'>,
  target: Pick<DocketBoard, 'board' | 'statuses'>,
): string {
  const n = cards.length;
  const there = orderStatuses(target.statuses);
  const lines = [...new Set(cards.map((c) => c.status))].flatMap((id) => {
    const from = d.statuses.find((s) => s.id === id);
    if (!from) return [];
    const land = there.find((s) => s.type === from.type) ?? there[0];
    return land ? [`${from.name} → ${land.name}`] : [];
  });
  const seen =
    d.board.kind === 'private' && to.kind === 'team' ? ` Members of ${to.name} will see these ${n} issues.` : '';
  const sameTeam = target.board.linear.state !== 'off' && target.board.linear.team === d.board.linear.team;
  const linear = d.board.linear.state !== 'off' && !sameTeam ? ' They stop syncing with Linear (the link stays).' : '';
  return `Move ${n === 1 ? 'this issue' : `these ${n} issues`} to ${to.name}? ${lines.join(', ')}.${seen}${linear}`;
}

/** A due date typed as a day. */
function DaySheet({
  open,
  value,
  onClose,
  onPick,
}: {
  open: boolean;
  value: string;
  onClose: () => void;
  onPick: (day: string) => void;
}) {
  const [day, setDay] = useState(value);
  // each opening starts from the issue's day
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setDay(value);
  }
  return (
    <FormSheet
      open={open}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title="Due date"
      submit="Set"
      canSubmit={/^\d{4}-\d{2}-\d{2}$/.test(day)}
      onSubmit={() => {
        onPick(day);
        onClose();
      }}
    >
      <Group>
        <Row
          title="Day"
          trailing={
            <TextField
              aria-label="Due date"
              type="date"
              value={day}
              onChange={(e) => {
                setDay(e.target.value);
              }}
            />
          }
        />
      </Group>
    </FormSheet>
  );
}

/** The sheet for `kind` over `cards`. */
export function PropSheet({
  d,
  kind,
  cards,
  boards = [],
  onChange,
  onClose,
  onOpen,
  onArchive,
  onHandOff,
  onMove,
}: {
  d: DocketBoard;
  kind: PickKind | null;
  cards: DocketCard[];
  boards?: DocketBoardSummary[];
  onChange: BulkChange;
  onClose: () => void;
  onOpen: (kind: PickKind) => void;
  onArchive: () => unknown;
  onHandOff?: () => unknown;
  onMove?: (to: DocketBoardSummary) => unknown;
}) {
  const today = ymd(new Date(useNow(60_000)));
  const [first] = cards;
  const all = <V,>(of: (c: DocketCard) => V) =>
    first && cards.every((c) => of(c) === of(first)) ? of(first) : undefined;
  const shared = sharedLabels(cards);
  const mine = myAgent(d);
  const mineName = d.assignable.find((a) => a.assignee.kind === 'agent' && a.assignee.agent === mine)?.name || mine;
  const anyAgent = cards.some((c) => c.assignee?.kind === 'agent');
  const elsewhere = moveTargets(boards, d.board.key);
  const open = (k: PickKind) => kind === k && !!first;
  const sheet = {
    onOpenChange: (o: boolean) => {
      if (!o) onClose();
    },
  };
  const labelColor = (name: string) =>
    d.labels.find((l) => l.name.toLowerCase() === name.toLowerCase())?.color || 'currentColor';
  const knownLabels = d.labels.map((l) => l.name);
  const due = all((c) => c.due) ?? '';
  return (
    <>
      <PickerSheet
        {...sheet}
        open={open('status')}
        title="Status"
        placeholder="Change status…"
        value={all((c) => c.status) ?? ''}
        items={orderStatuses(d.statuses).map((s, i) => ({
          value: s.id,
          label: s.name,
          icon: <StatusMark status={s} decorative />,
          hint: i < 9 ? String(i + 1) : undefined,
        }))}
        onPick={(status) => onChange({ status })}
      />
      <PickerSheet
        {...sheet}
        open={open('priority')}
        title="Priority"
        placeholder="Change priority…"
        value={all((c) => c.priority) === undefined ? '' : String(all((c) => c.priority))}
        items={PRIORITIES.map((p, i) => ({
          value: String(p),
          label: PRIORITY_LABEL[p],
          icon: <PriorityIcon priority={p} label={PRIORITY_LABEL[p]} decorative />,
          hint: String(i),
        }))}
        onPick={(v) => onChange({ priority: Number(v) as DocketCard['priority'] })}
      />
      <PickerSheet
        {...sheet}
        open={open('assignee')}
        title="Assignee"
        placeholder="Assign to…"
        value={all((c) => actorKey(c.assignee)) ?? '\u0000mixed'}
        items={assigneeItems(d, mine && onHandOff ? `Hand to ${mineName}` : undefined)}
        onPick={(v) => {
          if (v === HAND_TO) void onHandOff?.();
          else
            onChange({ assignee: v ? (d.assignable.find((a) => actorKey(a.assignee) === v)?.assignee ?? null) : null });
        }}
      />
      <PickerSheet
        {...sheet}
        open={open('labels')}
        title="Labels"
        placeholder="Change labels…"
        values={shared}
        items={[
          ...knownLabels,
          ...shared.filter((v) => !knownLabels.some((k) => k.toLowerCase() === v.toLowerCase())),
        ].map((name) => ({
          value: name,
          label: name,
          icon: <LabelDot color={labelColor(name)} />,
        }))}
        onPick={(name) => {
          const has = shared.some((v) => v.toLowerCase() === name.toLowerCase());
          onChange(
            labelChange(shared, has ? shared.filter((v) => v.toLowerCase() !== name.toLowerCase()) : [...shared, name]),
          );
        }}
        onCreate={(name) => onChange(labelChange(shared, [...shared, name]))}
      />
      {d.scale.length > 0 && (
        <PickerSheet
          {...sheet}
          open={open('estimate')}
          title="Estimate"
          placeholder="Set estimate…"
          value={(all((c) => c.estimate) ?? null) === null ? 'none' : String(all((c) => c.estimate))}
          items={[
            { value: 'none', label: 'No estimate' },
            ...d.scale.map((n) => ({ value: String(n), label: estimateLabel(d, n) })),
          ]}
          onPick={(v) => onChange({ estimate: v === 'none' ? null : Number(v) })}
        />
      )}
      <PickerSheet
        {...sheet}
        open={open('due')}
        title="Due date"
        placeholder="Due…"
        value={due}
        items={[
          { value: today, label: 'Today', hint: dayMonth(today) },
          { value: addDays(today, 1), label: 'Tomorrow', hint: dayMonth(addDays(today, 1)) },
          { value: nextWeek(today), label: 'Next week', hint: dayMonth(nextWeek(today)) },
          { value: '\u0000day', label: 'Pick a day…', icon: <Icon name="clock" /> },
          ...(due ? [{ value: '', label: 'Clear the due date', icon: <Icon name="close" /> }] : []),
        ]}
        onPick={(v) => {
          if (v === '\u0000day') onOpen('day');
          else onChange({ due: v });
        }}
      />
      <DaySheet open={open('day')} value={due} onClose={onClose} onPick={(day) => onChange({ due: day })} />
      {d.projects.length > 0 && (
        <PickerSheet
          {...sheet}
          open={open('project')}
          title="Project"
          placeholder="Set project…"
          value={all((c) => c.project) || 'none'}
          items={[{ value: 'none', label: 'No project' }, ...d.projects.map((p) => ({ value: p.id, label: p.name }))]}
          onPick={(v) => onChange({ project: v === 'none' ? '' : v })}
        />
      )}
      {onMove && (
        <PickerSheet
          {...sheet}
          open={open('board')}
          title="Move to board"
          placeholder="Move to board…"
          items={elsewhere.map((b) => ({
            value: b.key,
            label: b.name,
            icon: <Icon name={b.kind === 'private' ? 'key' : 'people'} />,
            hint: b.kind === 'private' ? 'Private' : plural(b.members, 'member'),
            group: b.kind === 'private' ? 'Private' : 'Team',
          }))}
          onPick={(key) => {
            const to = elsewhere.find((b) => b.key === key);
            if (to) void onMove(to);
          }}
        />
      )}
      <PickerSheet
        {...sheet}
        open={open('more')}
        title={cards.length > 1 ? `${cards.length} issues` : 'More actions'}
        placeholder="Do…"
        items={[
          ...(d.scale.length ? [{ value: 'estimate', label: 'Set the estimate…', icon: <Icon name="info" /> }] : []),
          { value: 'due', label: 'Set the due date…', icon: <Icon name="clock" /> },
          ...(d.projects.length ? [{ value: 'project', label: 'Add to project…', icon: <Icon name="folder" /> }] : []),
          ...(mine && onHandOff ? [{ value: 'agent', label: `Hand to ${mineName}`, icon: <Icon name="bot" /> }] : []),
          ...(anyAgent ? [{ value: 'unagent', label: 'Take off the agent', icon: <Icon name="close" /> }] : []),
          ...(onMove && elsewhere.length
            ? [{ value: 'board', label: 'Move to board…', icon: <Icon name="board" /> }]
            : []),
          {
            value: 'archive',
            label: cards.length > 1 ? `Archive ${cards.length} issues` : 'Archive',
            icon: <Icon name="archive" />,
          },
        ]}
        onPick={(v) => {
          if (v === 'agent') void onHandOff?.();
          else if (v === 'unagent') onChange({ assignee: null });
          else if (v === 'archive') void onArchive();
          else if (v === 'estimate' || v === 'due' || v === 'project' || v === 'board')
            setTimeout(() => {
              onOpen(v);
            }, 0);
        }}
      />
    </>
  );
}

/** Moves `cards` to `to` once its statuses are read and the viewer says yes; `onDone` either way. */
export function MoveIssues({
  d,
  cards,
  to,
  onDone,
}: {
  d: DocketBoard;
  cards: DocketCard[];
  to: DocketBoardSummary | null;
  onDone: (moved: boolean) => void;
}) {
  const target = useDocketBoard(to?.key ?? '');
  const act = useDocketAct(d.board.key);
  const { confirm, toast } = useFeedback();
  const asked = useRef('');
  const done = useRef(onDone);
  useEffect(() => {
    done.current = onDone;
  });
  useEffect(() => {
    if (!to) {
      asked.current = '';
      return;
    }
    if (asked.current === to.key) return;
    if (target.error) {
      asked.current = to.key;
      toast(target.error.message, true);
      done.current(false);
      return;
    }
    const there = target.data;
    if (!there) return;
    asked.current = to.key;
    void (async () => {
      if (!(await confirm(moveQuestion(d, cards, to, there), { action: 'Move' }))) {
        done.current(false);
        return;
      }
      const reply = await act('move-issues', { issues: cards.map((c) => c.id), board: to.key });
      // an issue its agent is working on stays, and Docket says why
      const stayed = reply && 'results' in reply ? reply.results.filter((r) => !r.moved) : [];
      const firstStayed = stayed[0];
      if (firstStayed) {
        const name = cards.find((c) => c.id === firstStayed.issue)?.identifier ?? firstStayed.issue;
        toast(
          stayed.length === 1
            ? `${name} stayed: ${firstStayed.why}`
            : `${stayed.length} issues stayed: ${firstStayed.why}`,
          true,
        );
      }
      done.current(!!reply);
    })();
  }, [to, target.data, target.error, d, cards, act, confirm, toast]);
  return null;
}

/** An issue to pick from the board: a parent, the other end of a relation. */
export function IssuePick({
  d,
  open,
  title,
  value,
  exclude,
  none,
  onClose,
  onPick,
}: {
  d: DocketBoard;
  open: boolean;
  title: string;
  value: string;
  exclude: string[];
  none?: string;
  onClose: () => void;
  onPick: (id: string) => void;
}) {
  const items = useMemo(
    () =>
      d.issues
        .filter((c) => !exclude.includes(c.id) && !c.archived)
        .map((c) => ({
          value: c.id,
          label: c.title,
          hint: c.identifier,
          keywords: [c.identifier],
          icon: <StatusMark status={d.statuses.find((s) => s.id === c.status)} decorative />,
        })),
    [d.issues, d.statuses, exclude],
  );
  return (
    <PickerSheet
      open={open}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={title}
      placeholder="Find an issue…"
      value={value}
      none={none}
      items={items}
      onPick={onPick}
    />
  );
}
