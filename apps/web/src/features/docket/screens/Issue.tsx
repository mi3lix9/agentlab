import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocation, useParams } from 'react-router';
import { ApiError } from '@/shared/api/client';
import { openOutside } from '@/shared/api/embed';
import { errorText } from '@agentlab/core/text-rules';
import {
  useDocketAct,
  useDocketBoard,
  useDocketBoards,
  useDocketInbox,
  useDocketIssue,
  useDocketUpload,
  type DocketAct,
} from '@/features/docket/api/docket';
import type {
  AskView as DocketAsk,
  Board as DocketBoard,
  CommentView as DocketComment,
  Issue as DocketIssue,
  IssueCard as DocketCard,
  MentionRun as DocketMentionRun,
} from '@agentlab/core/docket';
import {
  bulkShown,
  findCard,
  haltLine,
  historyLine,
  isClosedType,
  isHalting,
  isRunning,
  myAgent,
  PRIORITY_LABEL,
  RELATION_KINDS,
  RELATION_LABEL,
  RESUME_LABEL,
  roleAtLeast,
  runNote,
  STEPS,
  stepOf,
  type BulkValues,
  estimateLabel,
} from '@/features/docket/utils/docket';
import { isUploading, toggleTask } from '@/features/docket/utils/editing';
import { useFeedback } from '@/shared/hooks/feedback';
import { foldRuns } from '@/shared/utils/fold';
import { ago, dayMonth, plural } from '@/shared/utils/format';
import { SECOND_MS } from '@/shared/utils/time-units';
import { couldNot } from '@/shared/utils/jobs';
import { randomUuid } from '@/shared/utils/uuid';
import {
  useWide,
  useNow,
  AgentMark,
  BarButton,
  FieldRow,
  FormatBar,
  GlyphTile,
  Inline,
  link,
  page,
  PersonMark,
  PickerSheet,
  PinnedComposer,
  SendButton,
  RowMenu,
  say,
  Screen,
  SheetChip,
  Stack,
  Text,
  Thread,
  ThreadDim,
  ThreadFold,
  ThreadFoot,
  ThreadGone,
  ThreadMark,
  ThreadName,
  ThreadReaction,
  ThreadRow,
  ThreadTag,
  type RowAction,
  Button,
  Disclosure,
  EmptyState,
  Group,
  Icon,
  ScrollRow,
  Row,
  SkeletonRows,
} from '@agentlab/ui';
import {
  AgentPanel,
  IssueHead,
  IssueLayout,
  IssueSection,
  IssueTitle,
  RailGroup,
  RailRow,
} from '@/features/docket/components/IssuePage';
import { DecisionCard } from '@/shared/components/DecisionCard';
import { Editor, FORMAT_KEYS, Prose, type EditorHandle, type Upload } from '@/features/docket/components/Editor';
import { LabelDot, LabelPill, PriorityIcon, StatusMark } from '@/features/docket/components/IssueMarks';
import { Markdown } from '@/shared/components/Markdown';
import { RunLine, RunSteps, Waits } from '@/features/docket/components/IssueCard';
import { useShell, type IssuePreset } from '@/shared/hooks/shell';
import { useBack } from '@/shared/hooks/history';
import { actorMark, IssuePick, MoveIssues, moveTargets, PropSheet, useStopFirst, type PickKind } from './picks';

// One issue whole, as Linear's app lays it out: its key small in the bar and its title as the heading, its properties
// as chips right under it (a rail at the right on a desktop), what waits on you, the description, the agent's card,
// its sub-issues, relations and links, and one activity of history and comment threads, the composer pinned at the
// foot on a phone. A viewer reads it all and comments; the rest stays still.

const ATTACH = { value: 'attach', label: 'Attach an image or a PDF', icon: 'photo' } as const;

const ASK: Record<DocketAsk['kind'], { title: string; yes: string; no: string }> = {
  plan: { title: 'The plan waits for your OK', yes: 'Approve the plan', no: 'Not this plan' },
  merge: { title: 'Ready to merge', yes: 'Merge', no: 'Not yet' },
  start: { title: 'Start it?', yes: 'Start', no: 'Not now' },
  stop: { title: 'Stop the run?', yes: 'Stop it', no: 'Keep going' },
  question: { title: 'A question for you', yes: 'Send', no: 'Skip' },
  stalled: { title: 'Its chat went quiet', yes: 'Nudge', no: 'Stop' },
};

// S, P, A and L change the issue, as on the board; E edits its description
const KEYS: Partial<Record<string, PickKind>> = { s: 'status', p: 'priority', a: 'assignee', l: 'labels' };

const typing = (el: EventTarget | null) =>
  el instanceof HTMLElement && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
const dialogOpen = () => !!document.querySelector('[role="dialog"][data-open]:not([data-ending-style])');

/** Linear's cycle as a line: "Cycle 12" or "Cycle 12 · Polish". */
const cycleLine = ({ cycle }: Pick<DocketCard, 'cycle'>) =>
  cycle ? `Cycle ${cycle.number}${cycle.name && cycle.name !== String(cycle.number) ? ` · ${cycle.name}` : ''}` : '';

/** Where a new sub-issue starts: its parent's status while that is open. */
const openStatus = (d: DocketBoard, card: DocketCard) =>
  isClosedType(d.statuses.find((s) => s.id === card.status)?.type ?? 'backlog') ? undefined : card.status;

const linkTo = (card: DocketCard) => `${window.location.origin}/docket/${card.identifier}`;

/** A file put on the issue's board from one of its editors, and linked to the issue (on a board synced with Linear). */
function useIssueUpload(d: DocketBoard, card: DocketCard): Upload {
  const up = useDocketUpload(d.board.key);
  return useCallback<Upload>((file, onProgress) => up(file, card.id, onProgress), [up, card.id]);
}

export default function IssuePage() {
  const { ref = '' } = useParams();
  const upper = ref.toUpperCase();
  const boardKey = upper.split('-')[0] ?? '';
  const board = useDocketBoard(boardKey);
  const whole = useDocketIssue(upper);
  const d = board.data;
  const card = (d && findCard(d.issues, upper)) ?? whole.data?.issue;
  const back = { label: d?.board.name ?? 'Docket', to: `/docket/${boardKey}` };
  const missing = whole.error instanceof ApiError && whole.error.status === 404;
  if (!card || !d)
    return (
      <Screen inline title={upper} back={back}>
        {whole.error || board.error ? (
          <EmptyState
            icon={<Icon name={missing ? 'key' : 'alert'} />}
            tone="warn"
            title={missing ? `No issue ${upper} for you` : "Can't open this issue"}
          >
            {missing
              ? 'It does not exist, or its board is not shared with you: its owners add people.'
              : (whole.error ?? board.error)?.message}
          </EmptyState>
        ) : (
          <SkeletonRows count={8} />
        )}
      </Screen>
    );
  return <Body key={card.id} d={d} card={card} whole={whole.data} back={back} />;
}

function Body({
  d,
  card,
  whole,
  back,
}: {
  d: DocketBoard;
  card: DocketCard;
  whole: DocketIssue | undefined;
  back: { label: string; to: string };
}) {
  const act = useDocketAct(d.board.key);
  const upload = useIssueUpload(d, card);
  const goBack = useBack();
  const { confirm, undoable } = useFeedback();
  const stopFirst = useStopFirst(d);
  const { newIssue } = useShell();
  const boards = useDocketBoards().data?.boards ?? [];
  const canEdit = roleAtLeast(d.board.role, 'member');
  const [kind, setKind] = useState<PickKind | null>(null);
  const [editing, setEditing] = useState(false);
  const [addingLink, setAddingLink] = useState(false);
  const wide = useWide();
  const [moving, setMoving] = useState<DocketCard[] | null>(null);
  const [movingTo, setMovingTo] = useState<Parameters<typeof MoveIssues>[0]['to']>(null);
  const status = d.statuses.find((s) => s.id === card.status);
  const subscribed = whole?.issue.subscribed ?? false;
  const edit = (values: Record<string, unknown>) =>
    act(
      'edit-issue',
      { issue: card.id, ...values },
      {
        shown: (x) => ({ ...x, issues: x.issues.map((c) => (c.id === card.id ? { ...c, ...values } : c)) }),
        quiet: true,
      },
    );
  const change = async (values: BulkValues) =>
    (await stopFirst([card], values)) &&
    act(
      'bulk',
      { issues: [card.id], values },
      { shown: (x) => ({ ...x, issues: bulkShown(x.issues, [card.id], values, Date.now()) }), quiet: true },
    );
  // opening an issue reads its mentions, replies and asks
  const unread = useDocketInbox().data?.items.some((n) => n.issue === card.identifier && !n.read) ?? false;
  useEffect(() => {
    if (unread) void act('read-inbox', { issue: card.id }, { quiet: true });
  }, [unread, card.id, act]);
  // a link to a comment or to the ask (Needs you's rows) opens at it once the comments are in
  const { hash } = useLocation();
  const loaded = !!whole;
  useEffect(() => {
    if (!hash || !loaded) return;
    document.querySelector(`#${CSS.escape(decodeURIComponent(hash.slice(1)))}`)?.scrollIntoView({ block: 'center' });
  }, [hash, loaded]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target) || dialogOpen() || !canEdit) return;
      const k = KEYS[e.key];
      if (e.key === 'e') {
        e.preventDefault();
        setEditing(true);
      } else if (k) {
        e.preventDefault();
        setKind(k);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [canEdit]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(linkTo(card));
      say(`Copied the link to ${card.identifier}`);
    } catch {
      say('The browser kept the clipboard closed', { bad: true });
    }
  };
  const archive = async () => {
    const ok = await confirm(
      `Archive “${card.title}”? It leaves the board${card.linear.key ? '; in Linear it is canceled, never deleted' : ''}.`,
      { action: 'Archive', danger: true },
    );
    if (!ok || !(await act('archive-issue', { issue: card.id }, { quiet: true }))) return;
    goBack(back.to);
    undoable(`Archived ${card.identifier}.`, Date.now() + 6000, async () => {
      await act('unarchive-issue', { issue: card.id }, { quiet: true, rethrow: true });
      return `${card.identifier} is back.`;
    });
  };
  const subscribe = () => act('subscribe', { issue: card.id, on: !subscribed });
  const elsewhere = moveTargets(boards, d.board.key);
  const more: RowAction[] = [
    { label: 'Copy link', icon: 'link', onSelect: () => void copy() },
    ...(card.linear.url
      ? [
          {
            label: 'Open in Linear',
            icon: 'external',
            onSelect: () => {
              openOutside(card.linear.url);
            },
          },
        ]
      : []),
    ...(canEdit
      ? [
          {
            label: 'Add link…',
            icon: 'link',
            onSelect: () => {
              setAddingLink(true);
            },
          },
        ]
      : []),
    ...(canEdit && elsewhere.length
      ? [
          {
            label: 'Move to board…',
            icon: 'board',
            onSelect: () => {
              setMoving([card]);
            },
          },
        ]
      : []),
    ...(canEdit ? [{ label: 'Archive', icon: 'archive', danger: true, onSelect: () => void archive() }] : []),
  ];
  const create = (preset: IssuePreset) => {
    newIssue({ ...preset, board: d.board.key });
  };
  // the issue it duplicates: on the board it opens, only in Linear it links there
  const duplicate = card.duplicateOf
    ? (whole?.relations.find((r) => r.type === 'duplicate' && r.identifier === card.duplicateOf) ?? null)
    : null;
  const dupCard = card.duplicateOf ? d.issues.find((c) => c.identifier === card.duplicateOf) : undefined;
  const parent = d.issues.find((c) => c.id === card.parent);
  const parentRef = whole?.parentRef ?? null;
  const plans = [cycleLine(card), card.milestone?.name ?? ''].filter(Boolean);
  const agentBox = card.assignee?.kind === 'agent' || !!card.stage || (d.board.pipeline.on && canEdit && !!myAgent(d));
  const assigneeName = card.assignee
    ? card.assigneeName || (card.assignee.kind === 'agent' ? card.assignee.agent : '')
    : (card.linearAssignee?.name ?? '');
  const open = (k: PickKind | 'parent') =>
    canEdit
      ? () => {
          setKind(k as PickKind);
        }
      : undefined;
  // each property once, for a phone's chips and a desktop's rail: its icon, its value, whether it is unset
  const labelDots = card.labels
    .slice(0, 3)
    .map((l) => <LabelDot key={l} color={d.labels.find((x) => x.name === l)?.color || 'currentColor'} />);
  const props: { kind: PickKind | 'parent'; name: string; icon: ReactNode; value: string; empty: boolean }[] = [
    {
      kind: 'status',
      name: 'Status',
      icon: <StatusMark status={status} decorative />,
      value: status?.name ?? 'Status',
      empty: !status,
    },
    {
      kind: 'priority',
      name: 'Priority',
      icon: <PriorityIcon priority={card.priority} label={PRIORITY_LABEL[card.priority]} decorative />,
      value: card.priority ? PRIORITY_LABEL[card.priority] : 'Priority',
      empty: !card.priority,
    },
    {
      kind: 'assignee',
      name: 'Assignee',
      icon: card.assignee ? actorMark(card.assignee, assigneeName, true) : <Icon name="person" />,
      value: assigneeName ? (card.assignee?.kind === 'agent' ? `${assigneeName} · Agent` : assigneeName) : 'Assignee',
      empty: !assigneeName,
    },
    {
      kind: 'labels',
      name: 'Labels',
      icon: labelDots.length ? labelDots : <Icon name="tag" />,
      value:
        card.labels.length === 1
          ? (card.labels[0] ?? '')
          : card.labels.length
            ? plural(card.labels.length, 'label')
            : 'Labels',
      empty: !card.labels.length,
    },
    ...(d.scale.length > 0
      ? [
          {
            kind: 'estimate' as const,
            name: 'Estimate',
            icon: <Icon name="hash" />,
            value: card.estimate === null ? 'Estimate' : estimateLabel(d, card.estimate),
            empty: card.estimate === null,
          },
        ]
      : []),
    {
      kind: 'due',
      name: 'Due',
      icon: <Icon name="calendar" />,
      value: card.due ? dayMonth(card.due) : 'Due date',
      empty: !card.due,
    },
    {
      kind: 'parent',
      name: 'Parent',
      icon: <Icon name="library" />,
      value: parent ? `Under ${parent.identifier}` : parentRef ? `Under ${parentRef.identifier}` : 'Parent issue',
      empty: !parent && !parentRef,
    },
    ...(d.projects.length > 0
      ? [
          {
            kind: 'project' as const,
            name: 'Project',
            icon: <Icon name="folder" />,
            value: d.projects.find((p) => p.id === card.project)?.name ?? 'Project',
            empty: !card.project,
          },
        ]
      : []),
  ];
  // a viewer sees only what is set
  const shownProps = canEdit ? props : props.filter((p) => !p.empty);
  const description = whole?.issue.body ?? '';

  return (
    <Screen
      inline
      title={card.identifier}
      back={back}
      actions={
        whole ? (
          <BarButton icon="bell" label={subscribed ? 'Unsubscribe' : 'Subscribe'} onClick={() => void subscribe()} />
        ) : undefined
      }
      menu={more}
    >
      <IssueLayout
        rail={
          wide && (
            <>
              {card.pr && (
                <RailGroup label="Pull request">
                  <RailRow
                    name="Pull request"
                    icon={<Icon name="branch" />}
                    onPress={() => {
                      if (card.pr) openOutside(card.pr.url);
                    }}
                  >
                    {`#${card.pr.number} · ${card.pr.repo}`}
                  </RailRow>
                </RailGroup>
              )}
              <RailGroup label="Issue properties">
                {shownProps.map((p) =>
                  p.kind === 'labels' && card.labels.length ? (
                    <RailRow key={p.kind} name={p.name} wrap onPress={open(p.kind)}>
                      {card.labels.map((l) => (
                        <LabelPill
                          key={l}
                          name={l}
                          color={d.labels.find((x) => x.name === l)?.color || 'currentColor'}
                        />
                      ))}
                    </RailRow>
                  ) : (
                    <RailRow key={p.kind} name={p.name} icon={p.icon} empty={p.empty} onPress={open(p.kind)}>
                      {p.value}
                    </RailRow>
                  ),
                )}
                {plans.map((p) => (
                  <RailRow key={p} name="Cycle" icon={<Icon name="clock" />}>
                    {p}
                  </RailRow>
                ))}
              </RailGroup>
            </>
          )
        }
      >
        <IssueHead>
          <IssueTitle title={card.title} onSave={canEdit ? (title) => edit({ title }) : undefined} />
          {!wide && (
            <ScrollRow label="Properties" wrap>
              {shownProps.map((p) => (
                <SheetChip
                  key={p.kind}
                  icon={p.icon}
                  empty={p.empty}
                  label={`${p.name}: ${p.value}`}
                  onPress={open(p.kind)}
                >
                  {p.value}
                </SheetChip>
              ))}
            </ScrollRow>
          )}
          {parent && (
            <Group>
              <Row
                icon={<StatusMark status={d.statuses.find((s) => s.id === parent.status)} />}
                title={parent.title}
                detail={`Parent · ${parent.identifier}`}
                chevron
                render={page(`/docket/${parent.identifier}`)}
              />
            </Group>
          )}
          {!parent && parentRef && (
            <Group>
              <Row
                icon={<GlyphTile icon="link" />}
                title={parentRef.identifier}
                detail="Parent, in Linear"
                chevron
                render={link(parentRef.url)}
              />
            </Group>
          )}
          {card.duplicateOf && (
            <Group>
              <Row
                icon={<GlyphTile icon="copy" />}
                title={`Duplicate of ${card.duplicateOf}`}
                detail={dupCard?.title ?? duplicate?.title}
                chevron
                render={
                  dupCard ? page(`/docket/${dupCard.identifier}`) : duplicate?.url ? link(duplicate.url) : undefined
                }
              />
            </Group>
          )}
        </IssueHead>
        {whole && (
          <Stack gap="none" label="Description">
            {editing ? (
              <Description
                d={d}
                body={description}
                upload={upload}
                onDone={() => {
                  setEditing(false);
                }}
                onSave={(body) => edit({ body })}
              />
            ) : (
              <>
                <Prose
                  text={description}
                  board={d.board.id}
                  empty="Add a description…"
                  onEdit={
                    canEdit
                      ? () => {
                          setEditing(true);
                        }
                      : undefined
                  }
                  onToggleTask={canEdit ? (n) => edit({ body: toggleTask(description, n) }) : undefined}
                />
                {canEdit && description.trim() && (
                  <Inline>
                    <Button
                      variant="plain"
                      size="sm"
                      onClick={() => {
                        setEditing(true);
                      }}
                    >
                      <Icon name="edit" />
                      Edit the description
                    </Button>
                  </Inline>
                )}
              </>
            )}
          </Stack>
        )}
        {/* what waits on the viewer, then the run it is part of */}
        {card.ask && <Decision card={card} d={d} act={act} />}
        <Jobs card={card} d={d} whole={whole} act={act} />
        {agentBox && <Agent card={card} d={d} canEdit={canEdit} act={act} />}
        <SubIssues card={card} d={d} whole={whole} canEdit={canEdit} act={act} onCreate={create} />
        <Relations card={card} d={d} whole={whole} canEdit={canEdit} act={act} />
        <Links
          card={card}
          whole={whole}
          canEdit={canEdit}
          adding={addingLink}
          onAdded={() => {
            setAddingLink(false);
          }}
          act={act}
        />
        <Activity
          card={card}
          d={d}
          whole={whole}
          act={act}
          subscribed={subscribed}
          onSubscribe={whole ? subscribe : undefined}
        />
      </IssueLayout>
      {canEdit && (
        <>
          <PropSheet
            d={d}
            kind={kind === ('parent' as PickKind) ? null : kind}
            cards={[card]}
            boards={boards}
            onChange={(values) => {
              if (values.status && values.status !== card.status) void change(values);
              else if (!values.status) void change(values);
            }}
            onClose={() => {
              setKind(null);
            }}
            onOpen={setKind}
            onArchive={() => void archive()}
            onMove={(to) => {
              setMovingTo(to);
            }}
          />
          <IssuePick
            d={d}
            open={kind === ('parent' as PickKind)}
            title="Parent issue"
            value={card.parent}
            exclude={[card.id, ...(whole?.children ?? [])]}
            none="No parent"
            onClose={() => {
              setKind(null);
            }}
            onPick={(parentId) => void edit({ parent: parentId })}
          />
          <PickerSheet
            open={moving !== null}
            onOpenChange={(o) => {
              if (!o) setMoving(null);
            }}
            title="Move to board"
            placeholder="Move to board…"
            items={elsewhere.map((b) => ({
              value: b.key,
              label: b.name,
              icon: <Icon name={b.kind === 'private' ? 'lock' : 'people'} />,
              group: b.kind === 'private' ? 'Private' : 'Team',
            }))}
            onPick={(key) => {
              setMovingTo(elsewhere.find((b) => b.key === key) ?? null);
            }}
          />
          <MoveIssues
            d={d}
            cards={[card]}
            to={movingTo}
            onDone={(moved) => {
              setMovingTo(null);
              setMoving(null);
              if (moved) goBack(back.to);
            }}
          />
        </>
      )}
    </Screen>
  );
}

/** The description in its editor: saved when the editor is left or on Cmd+Enter, Escape drops the change. */
function Description({
  d,
  body,
  upload,
  onDone,
  onSave,
}: {
  d: DocketBoard;
  body: string;
  upload: Upload;
  onDone: () => void;
  onSave: (body: string) => unknown;
}) {
  const [value, setValue] = useState(body);
  const save = () => {
    if (value !== body) void onSave(value);
    onDone();
  };
  return (
    <Editor
      d={d}
      value={value}
      onChange={setValue}
      upload={upload}
      label="Description"
      placeholder="What it is, and what done looks like"
      hint="Saved when you leave it · Esc drops the change"
      size="doc"
      focusOnMount
      onSubmit={save}
      onCancel={onDone}
      onBlur={save}
    />
  );
}

/** What the issue waits on its agent's owner for, decided right here by them (anyone else sees whom it waits on). A
 * merge's yes can be taken back for a few seconds. */
export function Decision({ card, d, act }: { card: DocketCard; d: DocketBoard; act: DocketAct }) {
  const a = card.ask;
  const now = useNow(1000);
  const { undoable } = useFeedback();
  const [state, setState] = useState<'waiting' | 'sending' | 'changing' | 'submitting' | 'failed' | 'other'>('waiting');
  const [error, setError] = useState('');
  if (!a) return null;
  const words = ASK[a.kind];
  const mine = a.to === d.me.email;
  const owner = d.members.find((m) => m.email === a.to)?.name ?? a.to;
  const agent = card.assignee?.kind === 'agent' ? card.assigneeName || card.assignee.agent : card.assigneeName;
  if (!mine)
    return (
      <Group header={`Waits on ${owner}`}>
        <Row icon={<GlyphTile icon="alert" tone="warn" />} title={words.title} wrap />
        {a.text && (
          <Disclosure summary="What it asks">
            <Markdown text={a.text} board={d.board.id} />
          </Disclosure>
        )}
      </Group>
    );
  if (a.kind === 'merge' && a.mergeAt > now)
    return (
      <Group header="Needs you">
        <Row
          icon={<GlyphTile icon="branch" tone="warn" />}
          title={`Merging in ${Math.max(1, Math.ceil((a.mergeAt - now) / SECOND_MS))} s`}
          trailing={
            <Button variant="gray" size="sm" onClick={() => void act('undo', { issue: card.id })}>
              Undo
            </Button>
          }
        />
      </Group>
    );
  const decide = (yes: boolean, text = '') => {
    setState(text ? 'submitting' : 'sending');
    void act('decide', { issue: card.id, yes, text }, { quiet: a.kind === 'merge' && yes, rethrow: true }).then(
      () => {
        setState('other');
        if (a.kind === 'merge' && yes)
          undoable(`Merging ${card.pr ? `#${card.pr.number}` : card.title}`, Date.now() + 6000, async () => {
            const r = await act('undo', { issue: card.id }, { quiet: true, rethrow: true });
            setState('waiting'); // the merge waits on them again
            return r?.message ?? 'Undone: nothing was merged.';
          });
      },
      (e: unknown) => {
        setError(errorText(e));
        setState('failed');
      },
    );
  };
  if (state === 'other') return null;
  return (
    <DecisionCard
      mark={<AgentMark name={agent || 'agent'} />}
      who={`${agent || 'Its agent'} · ${card.identifier}`}
      when={ago(a.at, now)}
      title={words.title}
      out={a.text}
      asks={a.kind === 'question'}
      anchor="ask"
      yes={words.yes}
      no={words.no}
      canChange={a.kind === 'plan'}
      state={state}
      error={error}
      onSend={() => {
        decide(true);
      }}
      onDecline={() => {
        decide(false);
      }}
      onChange={() => {
        setState('changing');
      }}
      onCancelChange={() => {
        setState('waiting');
      }}
      onSubmitChange={(text) => {
        decide(a.kind === 'question', text);
      }}
      onRetry={() => {
        setState('waiting');
      }}
    />
  );
}

/** The calls about this issue that wait on another try or ran out of them, each with its reason; a failed one can be
 * sent again. */
function Jobs({
  card,
  d,
  whole,
  act,
}: {
  card: DocketCard;
  d: DocketBoard;
  whole: DocketIssue | undefined;
  act: DocketAct;
}) {
  const now = useNow(5000);
  const list = (whole?.jobs ?? d.jobs.filter((j) => j.issue === card.id).map((j) => j.job)).filter(
    (j) => j.state === 'retrying' || j.state === 'failed',
  );
  if (!list.length) return null;
  return (
    <Group header="Calls that did not go through">
      {list.map((j) => {
        const failed = j.state === 'failed';
        const next = j.nextTryAt ? Math.max(0, Math.round((j.nextTryAt - now) / SECOND_MS)) : null;
        return (
          <Row
            key={`${j.queue}/${j.id}`}
            icon={<GlyphTile icon={failed ? 'alert' : 'restart'} tone={failed ? 'bad' : 'warn'} />}
            // a failure's reason is in its title, which wraps where a detail line would cut it off
            title={failed ? `${couldNot(j)}${j.failedReason ? `: ${j.failedReason}` : ''}` : `Retrying: ${j.title}`}
            detail={
              failed ? undefined : `Try ${j.attempt + 1} of ${j.attempts}${next !== null ? `, in ${next} s` : ''}`
            }
            wrap
            trailing={
              failed ? (
                <Button variant="gray" size="sm" onClick={() => void act('retry-job', { issue: card.id, job: j.id })}>
                  Retry
                </Button>
              ) : undefined
            }
          />
        );
      })}
    </Group>
  );
}

/** The agent's work on it: Plan → Work → PR → Review → Merge, where its run stands, and Start and Stop for the agent's
 * owner. Merges run as the owner, after their OK. */
function Agent({ card, d, canEdit, act }: { card: DocketCard; d: DocketBoard; canEdit: boolean; act: DocketAct }) {
  const wide = useWide();
  const running = isRunning(card);
  const closed = isClosedType(d.statuses.find((s) => s.id === card.status)?.type ?? 'backlog');
  const agent = card.assignee?.kind === 'agent' ? card.assignee.agent : '';
  const owns = !!agent && d.me.agents.includes(agent);
  const mine = myAgent(d);
  const idle = agent
    ? owns
      ? d.board.pipeline.start === 'ask'
        ? 'Waits for your Start.'
        : 'Starts once it is in Ready.'
      : `${card.assigneeName || agent} starts once its owner says so.`
    : 'No agent on it.';
  const tone =
    card.waitsOn === 'you' ? 'waits' : card.stage === 'failed' || card.waitsOn === 'stuck' ? 'failed' : 'now';
  const stuckInQueue = card.stage === 'queued' && card.waitsOn === 'stuck';
  // the run's line above already says what a queued run waits for, or that it hasn't started
  const said = card.stage === 'queued' ? card.wait !== null || stuckInQueue : isRunning(card) && card.wait !== null;
  const notes = [
    said ? '' : runNote(card),
    haltLine(card),
    card.linear.synced === 'error' ? 'Not synced with Linear.' : '',
  ].filter(Boolean);
  const pr = card.pr;
  const actions = [
    canEdit && !agent && mine && (
      <Button
        key="assign"
        variant="gray"
        size="sm"
        onClick={() => void act('edit-issue', { issue: card.id, assignee: { kind: 'agent', agent: mine } })}
      >
        <Icon name="bot" />
        {`Assign to ${mine}`}
      </Button>
    ),
    // a failed or stopped run goes back to the chat that holds its plan (Start begins as if there were none)
    canEdit && owns && card.resume && (
      <Button key="resume" variant="gray" size="sm" onClick={() => void act('resume', { issue: card.id })}>
        <Icon name="restart" />
        {RESUME_LABEL[card.resume]}
      </Button>
    ),
    // a start it already asks for is answered in Needs you
    canEdit && owns && !running && !closed && d.board.pipeline.on && card.ask?.kind !== 'start' && (
      <Button key="start" variant="gray" size="sm" onClick={() => void act('start', { issue: card.id })}>
        <Icon name="play" />
        Start now
      </Button>
    ),
    // its agent never took it up: Start calls the agent again for the same run
    canEdit && owns && stuckInQueue && (
      <Button key="again" variant="gray" size="sm" onClick={() => void act('start', { issue: card.id })}>
        <Icon name="restart" />
        Try again
      </Button>
    ),
    canEdit && owns && running && (
      <Button key="stop" variant="gray" size="sm" onClick={() => void act('stop', { issue: card.id })}>
        <Icon name="pause" />
        Stop
      </Button>
    ),
    // a desktop's pull request sits atop the rail
    pr && !wide && (
      <Button
        key="pr"
        variant="gray"
        size="sm"
        onClick={() => {
          openOutside(pr.url);
        }}
      >
        <Icon name="branch" />
        {`Open #${pr.number}`}
      </Button>
    ),
  ].filter(Boolean);
  return (
    <AgentPanel label="The agent's run" actions={actions.length ? actions : undefined}>
      <RunSteps names={STEPS} at={stepOf(card)} tone={tone} />
      <Stack gap="tight">
        <Inline gap="sm" wrap>
          {/* a chat being stopped, that would not stop, or a failed run, says so in its run line, not again here */}
          {!card.ask && card.stage !== 'failed' && card.halt?.state !== 'stuck' && !isHalting(card) && card.waitsOn && (
            <Waits card={card} />
          )}
          {card.stage ? (
            <RunLine card={card} />
          ) : (
            <Text variant="subhead" tone="muted">
              {idle}
            </Text>
          )}
        </Inline>
        {card.picked && card.stage && (
          <Text variant="footnote" tone="muted">
            {card.picked}
          </Text>
        )}
        {pr && !wide && <Text variant="footnote" tone="muted">{`Pull request #${pr.number} · ${pr.repo}`}</Text>}
        {notes.map((n) => (
          <Text key={n} variant="footnote" tone={n === 'Not synced with Linear.' ? 'bad' : 'muted'}>
            {n}
          </Text>
        ))}
      </Stack>
    </AgentPanel>
  );
}

/** Its sub-issues with how many are done, and a row to add one. */
function SubIssues({
  card,
  d,
  whole,
  canEdit,
  act,
  onCreate,
}: {
  card: DocketCard;
  d: DocketBoard;
  whole: DocketIssue | undefined;
  canEdit: boolean;
  act: DocketAct;
  onCreate: (preset: IssuePreset) => void;
}) {
  const wide = useWide();
  const kids = (whole?.children ?? [])
    .map((id) => d.issues.find((c) => c.id === id))
    .filter((c): c is DocketCard => !!c);
  const done = kids.filter((k) => k.closed).length;
  const statusFor = openStatus(d, card);
  if (!canEdit && !kids.length) return null;
  const details = () => {
    onCreate({ parent: card.id, status: statusFor });
  };
  return (
    <IssueSection
      title="Sub-issues"
      count={kids.length}
      done={done}
      // a desktop types one in the line below; More… opens the whole form
      action={
        canEdit && wide ? (
          <Button variant="plain" size="sm" onClick={details}>
            More…
          </Button>
        ) : undefined
      }
    >
      {kids.length > 0 && (
        <Group>
          {kids.map((k) => (
            <Row
              key={k.id}
              icon={<StatusMark status={d.statuses.find((s) => s.id === k.status)} />}
              title={k.title}
              detail={k.identifier}
              chevron
              render={page(`/docket/${k.identifier}`)}
            />
          ))}
        </Group>
      )}
      {canEdit &&
        (wide ? (
          <FieldRow
            label="New sub-issue"
            placeholder="Add a sub-issue…"
            button="Add"
            onSubmit={async (title) =>
              !!(await act(
                'create-issue',
                { board: d.board.id, title, parent: card.id, ...(statusFor ? { status: statusFor } : {}) },
                { quiet: true },
              ))
            }
          />
        ) : (
          <Inline>
            <Button variant="plain" size="sm" onClick={details}>
              <Icon name="plus" />
              Add sub-issue
            </Button>
          </Inline>
        ))}
    </IssueSection>
  );
}

/** Blocks, blocked by, related, duplicates: each a row that opens the other issue, with a way to remove it; adding
 * one asks for the kind, then the issue. */
function Relations({
  card,
  d,
  whole,
  canEdit,
  act,
}: {
  card: DocketCard;
  d: DocketBoard;
  whole: DocketIssue | undefined;
  canEdit: boolean;
  act: DocketAct;
}) {
  const [relation, setRelation] = useState<(typeof RELATION_KINDS)[number] | null>(null);
  const relations = whole?.relations ?? [];
  if (!canEdit && !relations.length) return null;
  return (
    <IssueSection
      title="Relations"
      count={relations.length}
      action={
        canEdit ? (
          <RowMenu
            label="Add relation"
            icon="plus"
            text
            actions={RELATION_KINDS.map((k) => ({
              label: `${RELATION_LABEL[k]}…`,
              onSelect: () => {
                setRelation(k);
              },
            }))}
          />
        ) : undefined
      }
    >
      {relations.length > 0 && (
        <Group>
          {relations.map((r) => {
            const c = r.issue ? d.issues.find((x) => x.id === r.issue) : undefined;
            const remove = canEdit
              ? [
                  {
                    label: 'Remove',
                    icon: 'close',
                    danger: true,
                    onSelect: () => void act('unrelate', { issue: card.id, relation: r.id }),
                  },
                ]
              : [];
            return (
              <Row
                key={r.id}
                icon={c ? <StatusMark status={d.statuses.find((s) => s.id === c.status)} /> : <GlyphTile icon="link" />}
                title={c?.title ?? r.title}
                detail={`${RELATION_LABEL[r.type]} · ${r.identifier}${c ? '' : ` · ${r.state}`}`}
                render={c ? page(`/docket/${c.identifier}`) : r.url ? link(r.url) : undefined}
                accessory={remove.length ? <RowMenu label={`More for ${r.identifier}`} actions={remove} /> : undefined}
              />
            );
          })}
        </Group>
      )}
      {canEdit && (
        <IssuePick
          d={d}
          open={relation !== null}
          title={relation ? `${RELATION_LABEL[relation]}…` : 'Relation'}
          value=""
          exclude={[card.id]}
          onClose={() => {
            setRelation(null);
          }}
          onPick={(to) => {
            if (relation && to) void act('relate', { issue: card.id, type: relation, to });
            setRelation(null);
          }}
        />
      )}
    </IssueSection>
  );
}

/** Its pull requests and other links, each opening in a new tab; a row takes a new address. */
function Links({
  card,
  whole,
  canEdit,
  adding,
  onAdded,
  act,
}: {
  card: DocketCard;
  whole: DocketIssue | undefined;
  canEdit: boolean;
  /** Add link… was picked in the bar's menu: a line takes the address. */
  adding: boolean;
  onAdded: () => void;
  act: DocketAct;
}) {
  const links = whole?.links ?? [];
  if (!links.length && !(canEdit && adding)) return null;
  return (
    <IssueSection title="Links" count={links.length}>
      {links.length > 0 && (
        <Group>
          {links.map((l) => (
            <Row
              key={l.id}
              icon={<GlyphTile icon={l.pr ? 'branch' : 'link'} />}
              title={l.title || (l.pr ? `${l.pr.repo}#${l.pr.number}` : l.url)}
              detail={l.pr?.state}
              render={link(l.url)}
              accessory={
                canEdit ? (
                  <RowMenu
                    label={`More for ${l.title || l.url}`}
                    actions={[
                      {
                        label: 'Remove',
                        icon: 'close',
                        danger: true,
                        onSelect: () => void act('remove-link', { issue: card.id, link: l.id }),
                      },
                    ]}
                  />
                ) : undefined
              }
            />
          ))}
        </Group>
      )}
      {canEdit && adding && (
        <FieldRow
          label="Add a link"
          placeholder="https://…"
          button="Add"
          onSubmit={async (url) => {
            const added = !!(await act('add-link', { issue: card.id, url }));
            if (added) onAdded();
            return added;
          }}
        />
      )}
    </IssueSection>
  );
}

type Entry =
  | { at: number; kind: 'log'; key: string; icon: string; text: string }
  | {
      at: number;
      kind: 'thread';
      key: string;
      root: DocketComment;
      replies: DocketComment[];
      runs: DocketMentionRun[];
    };

/** The history and the comment threads in one timeline, oldest first (a thread at its first comment's time). A
 * companion asked in a thread shows there until its answer comes. */
function timeline(whole: DocketIssue, d: DocketBoard): Entry[] {
  const issue = (ref: string) =>
    d.issues.find((c) => c.id === ref || c.identifier === ref)?.identifier ?? 'another issue';
  const out: Entry[] = [];
  whole.history.forEach((e, i) => {
    const line = historyLine(e, issue, d.me.name);
    if (line) out.push({ at: e.at, kind: 'log', key: `log-${i}`, ...line });
  });
  const rootOf = new Map(whole.comments.map((c) => [c.id, c.parent || c.id]));
  for (const root of whole.comments.filter((c) => !c.parent))
    out.push({
      at: root.created,
      kind: 'thread',
      key: root.id,
      root,
      replies: whole.comments.filter((c) => c.parent === root.id).toSorted((a, b) => a.created - b.created),
      runs: whole.mentions.filter((r) => r.state !== 'answered' && rootOf.get(r.comment) === root.id),
    });
  return out.toSorted((a, b) => a.at - b.at);
}

/** Comments go up at once and come back with Docket's copy; a refused one is put back in the composer. When the refusal
 * is an @mentioned agent that can't read the board, its toast gives the agent access in one tap and sends the comment
 * again; `later` then clears the composer. */
function useComments(act: DocketAct, card: DocketCard, d: DocketBoard) {
  const issueRef = card.identifier;
  const send = async (body: string, parent = '', later?: () => void): Promise<boolean> => {
    const c: DocketComment = {
      id: randomUuid(),
      parent,
      body: body.trim(),
      author: { kind: 'person', email: d.me.email },
      authorName: d.me.name,
      created: Date.now(),
      edited: 0,
      deleted: false,
      reactions: [],
      mentions: [],
      linear: false,
      resolved: 0,
      resolvedBy: '',
    };
    try {
      const reply = await act(
        'comment',
        { issue: card.id, body: c.body, id: c.id, ...(parent ? { parent } : {}) },
        {
          issue: { ref: issueRef, shown: (i) => ({ ...i, comments: [...i.comments, c] }) },
          quiet: true,
          rethrow: true,
        },
      );
      if (reply?.message.startsWith('Asked')) say(reply.message);
      return !!reply;
    } catch (e) {
      const offer = e instanceof ApiError ? e.offer : undefined;
      const why = errorText(e);
      say(
        why,
        offer
          ? {
              bad: true,
              action: {
                label: `Give ${offer.name} access`,
                run: async () => {
                  const granted = await act(
                    'set-grant',
                    { board: offer.board, agent: offer.agent, level: offer.level },
                    { quiet: true },
                  );
                  if (granted && (await send(body, parent, later))) later?.();
                },
              },
            }
          : { bad: true },
      );
      return false;
    }
  };
  const patch = (id: string, change: (c: DocketComment) => DocketComment) => ({
    ref: issueRef,
    shown: (i: DocketIssue) => ({ ...i, comments: i.comments.map((c) => (c.id === id ? change(c) : c)) }),
  });
  return { send, patch };
}
type Comments = ReturnType<typeof useComments>;

function Activity({
  card,
  d,
  whole,
  act,
  subscribed,
  onSubscribe,
}: {
  card: DocketCard;
  d: DocketBoard;
  whole: DocketIssue | undefined;
  act: DocketAct;
  subscribed: boolean;
  onSubscribe?: () => unknown;
}) {
  const comments = useComments(act, card, d);
  const upload = useIssueUpload(d, card);
  const now = useNow(60_000);
  const wide = useWide();
  const entries = useMemo(() => (whole ? timeline(whole, d) : []), [whole, d]);
  // comments are the focus: stretches of activity fold to their first and last until tapped open
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  const shown = useMemo(() => foldRuns(entries, (e) => e.kind === 'log', unfolded), [entries, unfolded]);
  const [draft, setDraft] = useState('');
  const editor = useRef<EditorHandle>(null);
  // a phone's composer, pinned at the foot, opens up while it has the focus
  const [opened, setOpened] = useState(false);
  const { pageFoot } = useShell();
  const [me] = useState(() => ({})); // this screen's claim on the foot
  useLayoutEffect(() => {
    if (wide) return;
    pageFoot(me, opened ? 'open' : 'shut');
    return () => {
      pageFoot(me, 'none');
    };
  }, [wide, opened, pageFoot, me]);
  const send = async () => {
    const body = draft;
    if (!body.trim() || isUploading(body)) return;
    setDraft('');
    const sent = await comments.send(body, '', () => {
      setDraft((kept) => (kept === body ? '' : kept));
    });
    if (!sent) setDraft(body);
  };
  const canSend = !!draft.trim() && !isUploading(draft);
  return (
    <IssueSection
      title="Activity"
      action={
        onSubscribe && (
          <Button variant="plain" size="sm" onClick={() => void onSubscribe()}>
            {subscribed ? 'Unsubscribe' : 'Subscribe'}
          </Button>
        )
      }
    >
      {entries.length > 0 && (
        <Thread label="History and comments" cards>
          {shown.map((e) =>
            'fold' in e ? (
              <ThreadFold
                key={`fold-${e.key}`}
                label={`Show ${plural(e.hidden.length, 'activity item')}`}
                onOpen={() => {
                  setUnfolded((was) => new Set(was).add(e.key));
                }}
              />
            ) : e.kind === 'log' ? (
              <ThreadRow key={e.key} gutter={<ThreadMark icon={e.icon} />} time={ago(e.at, now)} label={e.text}>
                <ThreadDim>{e.text}</ThreadDim>
              </ThreadRow>
            ) : (
              <CommentThread key={e.key} d={d} card={card} entry={e} act={act} comments={comments} now={now} />
            ),
          )}
        </Thread>
      )}
      {wide ? (
        <Editor
          d={d}
          value={draft}
          onChange={setDraft}
          upload={upload}
          label="Comment"
          placeholder="Leave a comment…"
          hint="@ to mention someone"
          onSubmit={send}
          actions={
            <Button variant="filled" size="sm" disabled={!canSend} onClick={() => void send()}>
              Comment
            </Button>
          }
        />
      ) : (
        // a phone's composer waits on the foot of the page and rides the keyboard, its keys under it while written in
        <PinnedComposer
          label="Comment on the issue"
          trailing={<SendButton label="Comment" disabled={!canSend} onClick={send} />}
          tools={
            opened && (
              <FormatBar
                keys={[...FORMAT_KEYS, ATTACH]}
                onPress={(k) => {
                  if (k === 'attach') editor.current?.attach();
                  else editor.current?.format(k);
                }}
              />
            )
          }
        >
          <Editor
            d={d}
            value={draft}
            onChange={setDraft}
            upload={upload}
            label="Comment"
            placeholder="Leave a comment…"
            size="line"
            plain
            handle={editor}
            onSubmit={send}
            onFocus={() => {
              setOpened(true);
            }}
            onBlur={() => {
              setOpened(false);
            }}
          />
        </PinnedComposer>
      )}
    </IssueSection>
  );
}

const authorName = (d: DocketBoard, c: DocketComment) =>
  c.author.kind === 'person' && c.author.email === d.me.email ? 'You' : c.authorName;
const face = (d: DocketBoard, c: DocketComment) =>
  c.author.kind === 'agent' ? (
    <AgentMark name={c.authorName} size="small" />
  ) : (
    <PersonMark name={c.author.kind === 'person' && c.author.email === d.me.email ? d.me.name : c.authorName} />
  );

/** A companion (or an agent) asked by an @mention: thinking while it runs, then why it could not answer. */
function RunRow({ d, run, now }: { d: DocketBoard; run: DocketMentionRun; now: number }) {
  const live = run.state === 'queued' || run.state === 'started';
  const name =
    (run.companion ? d.companions.find((c) => c.agent === run.agent && c.handle === run.companion)?.name : '') ||
    run.companion ||
    run.agent;
  return (
    <ThreadRow nested first={false} gutter={<AgentMark name={name} size="small" />} time={ago(now, now)} label={name}>
      <ThreadDim>
        {live
          ? `${name} is ${run.state === 'queued' ? 'about to answer' : 'thinking'}…`
          : `${name} could not answer${run.reason ? `: ${run.reason}` : '.'}`}
      </ThreadDim>
    </ThreadRow>
  );
}

function CommentThread({
  d,
  card,
  entry,
  act,
  comments,
  now,
}: {
  d: DocketBoard;
  card: DocketCard;
  entry: Extract<Entry, { kind: 'thread' }>;
  act: DocketAct;
  comments: Comments;
  now: number;
}) {
  const [replying, setReplying] = useState(false);
  const [draft, setDraft] = useState('');
  const upload = useIssueUpload(d, card);
  // a resolved thread folds to one line, as in Linear; a tap opens it
  const [opened, setOpened] = useState(false);
  const { root } = entry;
  const resolved = root.resolved > 0;
  const send = async () => {
    const body = draft;
    if (!body.trim() || isUploading(body)) return;
    setDraft('');
    const sent = await comments.send(body, root.id, () => {
      setDraft((kept) => (kept === body ? '' : kept));
      setReplying(false);
    });
    if (!sent) setDraft(body);
    else setReplying(false);
  };
  const resolve = async (on: boolean) => {
    setOpened(false);
    await act(
      'resolve-thread',
      { comment: root.id, resolved: on },
      {
        quiet: true,
        issue: comments.patch(root.id, (x) => ({
          ...x,
          resolved: on ? Date.now() : 0,
          resolvedBy: on ? d.me.name : '',
        })),
      },
    );
  };
  const name = authorName(d, root);
  if (resolved && !opened) {
    const said = root.deleted ? 'This comment was deleted.' : (root.body.split('\n').find((l) => l.trim()) ?? '');
    return (
      <ThreadRow
        gutter={<ThreadMark icon="check" />}
        head={
          <>
            <ThreadName>{name}</ThreadName>
            <ThreadTag>Resolved</ThreadTag>
            {entry.replies.length > 0 && <ThreadDim>{plural(entry.replies.length, 'reply', 'replies')}</ThreadDim>}
          </>
        }
        time={ago(root.created, now)}
        label={`Resolved thread by ${name}`}
      >
        <ThreadDim>{said}</ThreadDim>
        <ThreadFoot>
          <Button
            variant="plain"
            size="sm"
            onClick={() => {
              setOpened(true);
            }}
          >
            Show the thread
          </Button>
        </ThreadFoot>
      </ThreadRow>
    );
  }
  const shared = { d, card, act, comments, now };
  return (
    <>
      <OneComment
        c={root}
        {...shared}
        onReply={() => {
          setReplying(true);
        }}
        onResolve={resolved ? undefined : () => void resolve(true)}
      />
      {entry.replies.map((r) => (
        <OneComment key={r.id} c={r} {...shared} nested />
      ))}
      {entry.runs.map((r) => (
        <RunRow key={r.id} d={d} run={r} now={now} />
      ))}
      {replying && (
        <ThreadRow nested first={false} time="" label="Reply">
          <Editor
            d={d}
            value={draft}
            onChange={setDraft}
            upload={upload}
            label="Reply"
            placeholder="Reply…"
            focusOnMount
            onSubmit={send}
            onCancel={() => {
              setReplying(false);
            }}
            actions={
              <>
                <Button
                  variant="plain"
                  size="sm"
                  onClick={() => {
                    setReplying(false);
                  }}
                >
                  Cancel
                </Button>
                <Button
                  variant="tinted"
                  size="sm"
                  disabled={!draft.trim() || isUploading(draft)}
                  onClick={() => void send()}
                >
                  Reply
                </Button>
              </>
            }
          />
        </ThreadRow>
      )}
      {resolved && (
        <ThreadRow nested first={false} gutter={<ThreadMark icon="check" />} time="" label="Resolved">
          <ThreadDim>{`Resolved${root.resolvedBy ? ` by ${root.resolvedBy === d.me.name ? 'you' : root.resolvedBy}` : ''}`}</ThreadDim>
          <ThreadFoot>
            <Button
              variant="plain"
              size="sm"
              onClick={() => {
                setOpened(false);
              }}
            >
              Fold
            </Button>
            <Button variant="plain" size="sm" onClick={() => void resolve(false)}>
              Unresolve
            </Button>
          </ThreadFoot>
        </ThreadRow>
      )}
    </>
  );
}

/** The viewer's reaction `emoji` added, or taken back when it was there. */
function toggled(list: DocketComment['reactions'], emoji: string, me: string): DocketComment['reactions'] {
  const at = list.find((r) => r.emoji === emoji);
  if (!at) return [...list, { emoji, people: [me], mine: true }];
  const people = at.mine ? at.people.filter((_, i) => i !== at.people.indexOf(me)) : [...at.people, me];
  return people.length
    ? list.map((r) => (r.emoji === emoji ? { ...r, people, mine: !at.mine } : r))
    : list.filter((r) => r.emoji !== emoji);
}

function OneComment({
  d,
  card,
  c,
  act,
  comments,
  now,
  nested,
  onReply,
  onResolve,
}: {
  d: DocketBoard;
  card: DocketCard;
  c: DocketComment;
  act: DocketAct;
  comments: Comments;
  now: number;
  nested?: boolean;
  onReply?: () => void;
  onResolve?: () => void;
}) {
  const { confirm } = useFeedback();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(c.body);
  const upload = useIssueUpload(d, card);
  const a = c.author;
  const mine = a.kind === 'person' && a.email === d.me.email;
  const name = authorName(d, c);
  const react = (emoji: string) =>
    act(
      'react',
      { comment: c.id, emoji },
      {
        quiet: true,
        issue: comments.patch(c.id, (x) => ({ ...x, reactions: toggled(x.reactions, emoji, d.me.name) })),
      },
    );
  const save = async () => {
    if (!value.trim() || value === c.body) {
      setEditing(false);
      return;
    }
    const r = await act(
      'edit-comment',
      { comment: c.id, body: value },
      { quiet: true, issue: comments.patch(c.id, (x) => ({ ...x, body: value, edited: Date.now() })) },
    );
    if (r) setEditing(false);
  };
  const remove = async () => {
    const asked = c.linear ? 'Delete your comment? It is deleted in Linear too.' : 'Delete your comment?';
    if (!(await confirm(asked, { action: 'Delete', danger: true }))) return;
    await act('delete-comment', { comment: c.id }, { issue: comments.patch(c.id, (x) => ({ ...x, deleted: true })) });
  };
  // an answer from one of the viewer's own agents or companions goes to Linear only when its owner shares it
  const shareable = a.kind === 'agent' && d.me.agents.includes(a.agent) && !c.linear && !!card.linear.key;
  const menu: RowAction[] = [
    ...(onResolve ? [{ label: 'Resolve thread', icon: 'check', onSelect: onResolve }] : []),
    ...(shareable && !c.deleted
      ? [{ label: 'Share to Linear', icon: 'send', onSelect: () => void act('share-comment', { comment: c.id }) }]
      : []),
    ...(mine && !c.deleted
      ? [
          {
            label: 'Edit',
            icon: 'edit',
            onSelect: () => {
              setValue(c.body);
              setEditing(true);
            },
          },
          { label: 'Delete', icon: 'trash', danger: true, onSelect: () => void remove() },
        ]
      : []),
  ];
  return (
    <ThreadRow
      card
      anchor={`comment-${c.id}`}
      nested={nested}
      gutter={face(d, c)}
      head={
        <>
          <ThreadName>{name}</ThreadName>
          {a.kind === 'agent' && a.companion && <ThreadTag>Companion</ThreadTag>}
          {a.kind === 'linear' && <ThreadTag>Linear</ThreadTag>}
          {c.edited > 0 && !c.deleted && <ThreadDim>edited</ThreadDim>}
          {card.linear.key && !c.linear && a.kind !== 'linear' && <ThreadDim>Only in Docket</ThreadDim>}
        </>
      }
      time={ago(c.created, now)}
      label={`Comment by ${name}`}
    >
      {c.deleted ? (
        <ThreadGone>This comment was deleted.</ThreadGone>
      ) : editing ? (
        <Editor
          d={d}
          value={value}
          onChange={setValue}
          upload={upload}
          label="Edit the comment"
          focusOnMount
          onSubmit={save}
          onCancel={() => {
            setEditing(false);
          }}
          actions={
            <>
              <Button
                variant="plain"
                size="sm"
                onClick={() => {
                  setEditing(false);
                }}
              >
                Cancel
              </Button>
              <Button variant="tinted" size="sm" onClick={() => void save()}>
                Save
              </Button>
            </>
          }
        />
      ) : (
        <Markdown text={c.body} board={d.board.id} compact />
      )}
      {!c.deleted && !editing && (
        <ThreadFoot>
          {c.reactions.map((r) => (
            <ThreadReaction
              key={r.emoji}
              emoji={r.emoji}
              people={r.people}
              mine={r.mine}
              onPress={() => void react(r.emoji)}
            />
          ))}
          <RowMenu
            label="Add a reaction"
            icon="smile"
            actions={d.reactions.map((emoji) => ({ label: emoji, onSelect: () => void react(emoji) }))}
          />
          {onReply && (
            <Button variant="plain" size="sm" onClick={onReply}>
              Reply
            </Button>
          )}
          {menu.length > 0 && <RowMenu label={`More for the comment by ${name}`} actions={menu} />}
        </ThreadFoot>
      )}
    </ThreadRow>
  );
}
