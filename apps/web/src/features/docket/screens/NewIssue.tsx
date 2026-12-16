import { useCallback, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { useDocketAct, useDocketBoard, useDocketBoards, useDocketUpload } from '@/features/docket/api/docket';
import type {
  Actor as DocketActor,
  Board as DocketBoard,
  IssueCard as DocketCard,
  Priority as DocketPriority,
} from '@agentlab/core/docket';
import {
  actorKey,
  bulkShown,
  estimateLabel,
  isClosedType,
  myAgent,
  PRIORITY_LABEL,
  type BulkValues,
} from '@/features/docket/utils/docket';
import { isUploading } from '@/features/docket/utils/editing';
import type { IssuePreset } from '@/shared/hooks/shell';
import { dayMonth, plural } from '@/shared/utils/format';
import {
  useWide,
  ChipMenu,
  ChipRow,
  ComposeFoot,
  FormatBar,
  say,
  SendButton,
  SheetChip,
  TitleField,
  ToggleChip,
  ConfirmDialog,
  FullSheet,
  FullSheetDock,
  Icon,
} from '@agentlab/ui';
import { Editor, FORMAT_KEYS, type EditorHandle, type Upload } from '@/features/docket/components/Editor';
import { LabelDot, PriorityIcon, StatusMark } from '@/features/docket/components/IssueMarks';
import { actorMark, IssuePick, PropSheet, type PickKind } from './picks';

// A new issue as Linear's app writes one: the whole screen on a phone (a dialog on a desktop), × · its board · ↑ at
// the top, a title and a description, and at the foot one sideways row of the issue's properties as chips, each
// opening its sheet, over the formatting keys; on a phone they ride the keyboard. An unset property's chip is faint.

const NEW_BOARD = '\u0000new';
const ATTACH = { value: 'attach', label: 'Attach an image or a PDF', icon: 'photo' } as const;

const firstOpen = (d: DocketBoard) =>
  (d.statuses.find((s) => s.role === 'backlog') ?? d.statuses.find((s) => !isClosedType(s.type)))?.id ?? '';

interface Draft {
  status: string;
  priority: DocketPriority;
  assignee: DocketActor | null;
  labels: string[];
  estimate: number | null;
  due: string;
  project: string;
  parent: string;
}

const startDraft = (d: DocketBoard | undefined, preset: IssuePreset): Draft => ({
  status: preset.status ?? (d ? firstOpen(d) : ''),
  priority: preset.priority ?? 0,
  assignee: null,
  labels: preset.labels ?? [],
  estimate: null,
  due: '',
  project: preset.project ?? '',
  parent: preset.parent ?? '',
});

/** The draft as a card, so the board's property sheets read and change it as they do an issue. */
const draftCard = (d: DocketBoard, x: Draft): DocketCard => ({
  id: '\u0000draft',
  board: d.board.id,
  identifier: '',
  number: 0,
  title: '',
  status: x.status,
  position: 0,
  priority: x.priority,
  labels: x.labels,
  project: x.project,
  assignee: x.assignee,
  assigneeName: '',
  linearAssignee: null,
  mine: false,
  estimate: x.estimate,
  due: x.due,
  parent: x.parent,
  children: [0, 0],
  comments: 0,
  blocked: false,
  waitingOn: [],
  closed: false,
  duplicateOf: '',
  cycle: null,
  milestone: null,
  links: 0,
  creator: { kind: 'person', email: d.me.email },
  stage: null,
  halt: null,
  resume: '',
  ask: null,
  pr: null,
  note: '',
  wait: null,
  ran: null,
  picked: '',
  waitsOn: '',
  linear: { key: '', url: '', synced: '' },
  archived: false,
  created: 0,
  updated: 0,
  entered: 0,
});

/** The new-issue sheet, opened from anywhere with what it starts with (`preset`): a column's status, a parent, a
 * title typed in the palette, the board it goes on. */
export function NewIssue({
  open,
  preset,
  onOpenChange,
}: {
  open: boolean;
  preset: IssuePreset;
  onOpenChange: (open: boolean) => void;
}) {
  // a new form each time it opens, from its preset
  const [round, setRound] = useState(0);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setRound((n) => n + 1);
  }
  return <Form key={round} open={open} preset={preset} onOpenChange={onOpenChange} />;
}

function Form({
  open,
  preset,
  onOpenChange,
}: {
  open: boolean;
  preset: IssuePreset;
  onOpenChange: (open: boolean) => void;
}) {
  const navigate = useNavigate();
  const wide = useWide();
  const boards = (useDocketBoards().data?.boards ?? []).filter((b) => b.role !== 'viewer');
  const [boardKey, setBoardKey] = useState(preset.board ?? '');
  const key = boardKey || boards[0]?.key || '';
  const d = useDocketBoard(open ? key : '').data;
  const act = useDocketAct(key);
  const up = useDocketUpload(key);
  // a file for the new issue goes on its board; the issue it is in comes with the create
  const upload = useCallback<Upload>((file, onProgress) => up(file, undefined, onProgress), [up]);
  const [title, setTitle] = useState(preset.title ?? '');
  const [body, setBody] = useState('');
  const [draft, setDraft] = useState<Draft>(() => startDraft(d, preset));
  const [more, setMore] = useState(false);
  const [kind, setKind] = useState<PickKind | 'parent' | null>(null);
  const [busy, setBusy] = useState(false);
  const [discard, setDiscard] = useState(false);
  const editor = useRef<EditorHandle>(null);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  // the board it opened on takes the preset; another board has its own statuses, people and issues, so it starts over
  const [shown, setShown] = useState('');
  if (d && d.board.key !== shown) {
    const first = !shown;
    setShown(d.board.key);
    setDraft((x) => (first ? { ...x, status: x.status || firstOpen(d) } : startDraft(d, {})));
  }
  const switching = !d || d.board.key !== key;
  const card = d ? draftCard(d, draft) : null;
  const agent = d ? myAgent(d) : '';
  const agentName = d?.assignable.find((a) => a.assignee.kind === 'agent' && a.assignee.agent === agent)?.name || agent;
  const handed = draft.assignee?.kind === 'agent' && draft.assignee.agent === agent && !draft.assignee.companion;
  const ready = d?.statuses.find((s) => s.role === 'ready')?.id;
  const backlog = d?.statuses.find((s) => s.role === 'backlog')?.id;
  // one tap hands it to the viewer's agent: Ready rather than Backlog, so it starts once made
  const handTo = (on: boolean) => {
    setDraft((x) => ({
      ...x,
      assignee: on ? { kind: 'agent', agent } : null,
      status: on && ready && x.status === backlog ? ready : !on && backlog && x.status === ready ? backlog : x.status,
    }));
  };
  const change = (values: BulkValues) => {
    if (!card) return;
    const [next] = bulkShown([card], [card.id], values, 0);
    if (next)
      setDraft((x) => ({
        ...x,
        status: next.status,
        priority: next.priority,
        assignee: next.assignee,
        labels: next.labels,
        estimate: next.estimate,
        due: next.due,
        project: next.project,
      }));
  };
  const typed = !!(title.trim() || body.trim());
  const close = () => {
    if (typed) setDiscard(true);
    else onOpenChange(false);
  };
  const submit = async () => {
    if (!d || !title.trim() || busy || switching || isUploading(body)) return;
    setBusy(true);
    const reply = await act(
      'create-issue',
      { board: d.board.id, title: title.trim(), body, ...draft },
      { quiet: true },
    );
    setBusy(false);
    if (!reply) return;
    const made = 'issue' in reply ? reply.issue : null;
    if (made)
      say(`${made.identifier} created`, {
        action: { label: 'Open', run: () => void navigate(`/docket/${made.identifier}`) },
        undo: async () => {
          await act('archive-issue', { issue: made.id }, { quiet: true, rethrow: true });
          return `${made.identifier} is gone.`;
        },
      });
    if (more) {
      setTitle('');
      setBody('');
      titleRef.current?.focus();
    } else onOpenChange(false);
  };
  const status = d?.statuses.find((s) => s.id === draft.status);
  const set = {
    estimate: draft.estimate !== null,
    labels: draft.labels.length > 0,
    project: !!draft.project,
    due: !!draft.due,
    parent: !!draft.parent,
  };
  const parent = d?.issues.find((c) => c.id === draft.parent);
  const assigneeName = d?.assignable.find((a) => actorKey(a.assignee) === actorKey(draft.assignee))?.name ?? '';
  const canCreate = !!title.trim() && !switching && !isUploading(body);

  return (
    <>
      <FullSheet
        open={open}
        onClose={close}
        label="New issue"
        center={
          boards.length > 0 && (
            <ChipMenu
              label="Board"
              icon="board"
              value={key}
              options={[
                ...boards.map((b) => ({ value: b.key, label: b.name })),
                { value: NEW_BOARD, label: 'New board…' },
              ]}
              onChange={(v) => {
                if (v !== NEW_BOARD) setBoardKey(v);
                else {
                  onOpenChange(false);
                  void navigate('/docket?new=board');
                }
              }}
            />
          )
        }
        action={<SendButton label="Create" disabled={!canCreate} busy={busy} onClick={submit} />}
      >
        <TitleField
          ref={titleRef}
          aria-label="Title"
          placeholder="Issue title"
          enterKeyHint="next"
          spellCheck
          value={title}
          onChange={(e) => {
            setTitle(e.target.value.replace(/\n/g, ' '));
          }}
          onKeyDown={(e) => {
            // Enter goes on to the description, Cmd+Enter creates it, as in Linear
            if (e.key !== 'Enter') return;
            e.preventDefault();
            if (e.metaKey || e.ctrlKey) void submit();
            else editor.current?.focus();
          }}
        />
        {d && (
          <Editor
            d={d}
            value={body}
            onChange={setBody}
            label="Description"
            placeholder="Description…"
            size="sheet"
            bare
            plain
            handle={editor}
            upload={upload}
            onSubmit={() => void submit()}
          />
        )}
        <FullSheetDock label="Properties and formatting">
          {/* every property as a chip, an unset one faint; the row scrolls sideways on a phone */}
          <ChipRow label="Properties" wrap={wide}>
            {d && (
              <SheetChip
                icon={<StatusMark status={status} decorative />}
                onPress={() => {
                  setKind('status');
                }}
              >
                {status?.name ?? 'Status'}
              </SheetChip>
            )}
            {d && (
              <SheetChip
                empty={!draft.assignee}
                icon={draft.assignee ? actorMark(draft.assignee, assigneeName, true) : <Icon name="person" />}
                onPress={() => {
                  setKind('assignee');
                }}
              >
                {assigneeName || 'Assignee'}
              </SheetChip>
            )}
            {agent && (
              <ToggleChip icon="bot" on={handed} onChange={handTo}>
                {`Hand to ${agentName}`}
              </ToggleChip>
            )}
            <SheetChip
              label={`Priority: ${PRIORITY_LABEL[draft.priority]}`}
              icon={<PriorityIcon priority={draft.priority} label={PRIORITY_LABEL[draft.priority]} decorative />}
              onPress={() => {
                setKind('priority');
              }}
            >
              {PRIORITY_LABEL[draft.priority]}
            </SheetChip>
            {d && d.scale.length > 0 && (
              <SheetChip
                label={draft.estimate === null ? undefined : `Estimate: ${estimateLabel(d, draft.estimate)}`}
                empty={!set.estimate}
                icon={<Icon name="hash" />}
                onPress={() => {
                  setKind('estimate');
                }}
              >
                {draft.estimate === null ? 'Estimate' : estimateLabel(d, draft.estimate)}
              </SheetChip>
            )}
            {d && (
              <SheetChip
                label={set.labels ? `Labels: ${draft.labels.join(', ')}` : undefined}
                empty={!set.labels}
                icon={
                  draft.labels[0] ? (
                    <LabelDot color={d.labels.find((l) => l.name === draft.labels[0])?.color || 'currentColor'} />
                  ) : (
                    <Icon name="tag" />
                  )
                }
                onPress={() => {
                  setKind('labels');
                }}
              >
                {draft.labels.length === 1
                  ? (draft.labels[0] ?? '')
                  : draft.labels.length
                    ? plural(draft.labels.length, 'label')
                    : 'Labels'}
              </SheetChip>
            )}
            {d && (d.projects.length > 0 || set.project) && (
              <SheetChip
                empty={!set.project}
                icon={<Icon name="folder" />}
                onPress={() => {
                  setKind('project');
                }}
              >
                {d.projects.find((p) => p.id === draft.project)?.name ?? 'Project'}
              </SheetChip>
            )}
            <SheetChip
              label={draft.due ? `Due: ${dayMonth(draft.due)}` : undefined}
              empty={!set.due}
              icon={<Icon name="calendar" />}
              onPress={() => {
                setKind('due');
              }}
            >
              {draft.due ? dayMonth(draft.due) : 'Due date'}
            </SheetChip>
            {d && (
              <SheetChip
                label={parent ? `Parent issue: ${parent.identifier}` : undefined}
                empty={!set.parent}
                icon={<Icon name="library" />}
                onPress={() => {
                  setKind('parent');
                }}
              >
                {parent ? `Under ${parent.identifier}` : 'Parent issue'}
              </SheetChip>
            )}
            {/* a desktop has its switch at the foot */}
            {!wide && (
              <ToggleChip icon="plus" on={more} onChange={setMore}>
                Create more
              </ToggleChip>
            )}
          </ChipRow>
          <FormatBar
            keys={d ? [...FORMAT_KEYS, ATTACH] : FORMAT_KEYS}
            onPress={(k) => {
              if (k === 'attach') editor.current?.attach();
              else editor.current?.format(k);
            }}
          />
          {wide && <ComposeFoot option="Create more" on={more} onChange={setMore} keys={['⌘', '↵', 'to create']} />}
        </FullSheetDock>
      </FullSheet>
      {d && card && (
        <>
          <PropSheet
            d={d}
            kind={kind === 'parent' ? null : kind}
            cards={[card]}
            onChange={change}
            onClose={() => {
              setKind(null);
            }}
            onOpen={setKind}
            onArchive={() => undefined}
          />
          <IssuePick
            d={d}
            open={kind === 'parent'}
            title="Parent issue"
            value={draft.parent}
            exclude={[]}
            none="No parent"
            onClose={() => {
              setKind(null);
            }}
            onPick={(id) => {
              setDraft((x) => ({ ...x, parent: id }));
            }}
          />
        </>
      )}
      <ConfirmDialog
        open={discard}
        title="Discard this issue?"
        text="What you wrote is lost."
        confirmLabel="Discard"
        cancelLabel="Keep editing"
        destructive
        onAnswer={(yes) => {
          setDiscard(false);
          if (yes) onOpenChange(false);
        }}
      />
    </>
  );
}
