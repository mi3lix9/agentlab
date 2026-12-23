import { useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router';
import { useDocketAct, useDocketArchived, useDocketBoard, type DocketAct } from '@/features/docket/api/docket';
import type {
  Board as DocketBoard,
  BoardRole as DocketBoardRole,
  Label as DocketLabel,
  Pipeline as DocketPipeline,
  Project as DocketProject,
} from '@agentlab/core/docket';
import { BOARD_KEY, HANDLE, HANDLE_RULE, handleOf, STATUS_TYPES } from '@agentlab/core/docket-rules';
import { resyncLine, ROLE_HELP, ROLE_LABEL } from '@/features/docket/utils/docket';
import {
  addStatus,
  colorName,
  ESTIMATES,
  moveRole,
  movesTo,
  PALETTE,
  PRESET_LABEL,
  PRESET_ORDER,
  PRESETS,
  presetOf,
  presetSummary,
  removeStatus,
  reorder,
  ROLE_TAG,
  roleTargets,
  rowsOf,
  statusesBody,
  statusProblem,
  TYPE_NAME,
  type StatusRow,
} from '@/features/docket/utils/docketSettings';
import { useFeedback } from '@/shared/hooks/feedback';
import { ago, plural } from '@/shared/utils/format';
import { randomUuid } from '@/shared/utils/uuid';
import {
  Button,
  EmptyState,
  Group,
  Icon,
  Row,
  SegmentedControl,
  SegmentedControlItem,
  SkeletonRows,
  Sortable,
  SortHandle,
  SwitchRow,
  Tag,
  AgentMark,
  ChipMenu,
  GlyphTile,
  Inline,
  PersonMark,
  PickerSheet,
  page,
  press,
  RowMenu,
  SaveBar,
  Screen,
  ScreenBoundary,
  SettingRow,
  Text,
  TextField,
} from '@agentlab/ui';
import { LabelDot } from '@/features/docket/components/IssueMarks';
import { DeleteBoard, doomedOf, useArchiveBoard } from './BoardEnds';
import { Companions, PersonaPage } from './Companions';

// A board's settings as pages, Linear's way: Board, Agents and Linear, with Board's people, archive and Customize's
// pages under it. Its owners change the board; everyone sets their own @handle and their agents' companions.

type Page =
  | 'board'
  | 'agents'
  | 'linear'
  | 'members'
  | 'archived'
  | 'details'
  | 'projects'
  | 'statuses'
  | 'labels'
  | 'companions';
const TITLE: Record<Page, string> = {
  board: 'Board',
  agents: 'Agents',
  linear: 'Linear',
  members: 'Members',
  archived: 'Archived issues',
  details: 'Key and details',
  projects: 'Projects',
  statuses: 'Statuses',
  labels: 'Labels',
  companions: 'Companions',
};
// where each page goes back to
const PARENT: Partial<Record<Page, Page>> = {
  members: 'board',
  archived: 'board',
  details: 'board',
  projects: 'board',
  statuses: 'board',
  labels: 'board',
  companions: 'agents',
};
const isPage = (p: string | undefined): p is Page => !!p && p in TITLE;

/** /docket/ENG/settings, /docket/ENG/settings/statuses, /docket/ENG/settings/companions/<agent>/<id or new>. */
export default function BoardSettings() {
  const { key = '' } = useParams();
  const { pathname } = useLocation();
  return (
    <ScreenBoundary
      key={pathname}
      title="Settings"
      back={{ label: key.toUpperCase(), to: `/docket/${key.toUpperCase()}` }}
    >
      <BoardSettingsPage />
    </ScreenBoundary>
  );
}

function BoardSettingsPage() {
  const { key = '', page: at, '*': rest = '' } = useParams();
  const boardKey = key.toUpperCase();
  const query = useDocketBoard(boardKey);
  const d = query.data;
  const act = useDocketAct(boardKey);
  const home = `/docket/${boardKey}/settings`;
  const p = isPage(at) ? at : null;
  const parent = p ? PARENT[p] : undefined;
  const back = p
    ? { label: parent ? TITLE[parent] : 'Settings', to: parent ? `${home}/${parent}` : home }
    : { label: d?.board.name ?? boardKey, to: `/docket/${boardKey}` };
  const [agent, persona] = rest.split('/');
  if (p === 'companions' && agent && persona && d)
    return <PersonaPage d={d} agent={agent} id={persona} back={{ label: 'Companions', to: `${home}/companions` }} />;
  const title = p ? TITLE[p] : 'Settings';
  if (!d)
    return (
      <Screen title={title} back={back}>
        {query.error ? (
          <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can't open this board">
            {query.error.message}
          </EmptyState>
        ) : (
          <SkeletonRows count={6} />
        )}
      </Screen>
    );
  const owner = d.board.role === 'owner';
  return (
    <Screen title={title} back={back} width="readable" status={p ? undefined : <span>{d.board.name}</span>}>
      {!p && <Sections d={d} home={home} />}
      {p === 'board' && <BoardSection d={d} act={act} home={home} />}
      {p === 'agents' && <AgentsSection d={d} act={act} home={home} />}
      {p === 'linear' && (owner ? <LinearSection d={d} act={act} /> : <OwnersOnly />)}
      {p === 'members' && <Members d={d} act={act} />}
      {p === 'archived' && <Archived d={d} act={act} />}
      {p === 'details' && (owner ? <Details d={d} act={act} /> : <OwnersOnly />)}
      {p === 'projects' && (owner ? <ProjectsEditor d={d} act={act} /> : <OwnersOnly />)}
      {p === 'statuses' && (owner ? <StatusesEditor d={d} act={act} /> : <OwnersOnly />)}
      {p === 'labels' && (owner ? <LabelsEditor d={d} act={act} /> : <OwnersOnly />)}
      {p === 'companions' && <Companions d={d} home={home} />}
    </Screen>
  );
}

const OwnersOnly = () => (
  <EmptyState icon={<Icon name="lock" />} title="Its owners set this">
    Ask an owner of the board to change it.
  </EmptyState>
);

/** The three sections, each saying where it stands. */
function Sections({ d, home }: { d: DocketBoard; home: string }) {
  const l = d.board.linear;
  const linear =
    l.state === 'ok'
      ? `Synced with ${l.team}`
      : l.state === 'error'
        ? 'Not syncing'
        : l.state === 'setup'
          ? 'Set up'
          : 'Off';
  return (
    <Group>
      <Row
        icon={<GlyphTile icon="board" />}
        title="Board"
        value={d.board.kind === 'team' ? plural(d.members.length, 'member') : 'Private'}
        chevron
        render={page(`${home}/board`)}
      />
      <Row
        icon={<GlyphTile icon="bot" />}
        title="Agents"
        value={d.board.pipeline.on ? PRESET_LABEL[presetOf(d.board.pipeline)] : 'Off'}
        chevron
        render={page(`${home}/agents`)}
      />
      {d.board.role === 'owner' && (
        <Row icon={<GlyphTile icon="link" />} title="Linear" value={linear} chevron render={page(`${home}/linear`)} />
      )}
    </Group>
  );
}

/** A short text setting saved by its button; `clean` shapes what is typed, `problem` says what Docket would refuse. */
function TextSetting({
  title,
  value,
  placeholder,
  onSave,
  clean = (v) => v,
  problem = () => '',
  footer,
}: {
  title: string;
  value: string;
  placeholder: string;
  onSave: (v: string) => unknown;
  clean?: (v: string) => string;
  problem?: (v: string) => string;
  footer?: string;
}) {
  const [v, setV] = useState(value);
  const typed = clean(v.trim());
  const wrong = typed === value ? '' : problem(typed);
  return (
    <Group header={title} footer={wrong || footer}>
      <SettingRow
        label={title}
        placeholder={placeholder}
        value={v}
        disabled={typed === value || !!wrong}
        onChange={(text) => {
          setV(clean(text));
        }}
        onSave={() => onSave(typed)}
      />
    </Group>
  );
}

const AUTOMATIC = "From the issue's files and links, the board's earlier runs, or its name";

/** Board: its name and repository, the viewer's own @handle, its people and archive, and Customize's pages. */
function BoardSection({ d, act, home }: { d: DocketBoard; act: DocketAct; home: string }) {
  const owner = d.board.role === 'owner';
  const repo = d.board.pipeline.repo;
  const missing = repo !== '' && d.repoFolder === '';
  const folders = [...new Map(d.repos.map((r) => [r.folder, r])).values()];
  const value = missing ? repo : d.repoFolder;
  const [picking, setPicking] = useState(false);
  return (
    <>
      {owner && (
        <TextSetting
          key={d.board.name}
          title="Name"
          value={d.board.name}
          placeholder="Engineering"
          onSave={(name) => act('edit-board', { board: d.board.id, name })}
        />
      )}
      {owner && (
        <Group
          footer={
            missing
              ? `${repo} is not in ${d.repos.length ? 'your agent’s workspace' : 'a workspace your agents told Docket of'}: runs fail until it is cloned there. Pick one, or Automatic.`
              : 'Where agents work. A project can name another.'
          }
        >
          <Row
            icon={<GlyphTile icon={missing ? 'alert' : 'branch'} tone={missing ? 'warn' : undefined} />}
            title="Repository"
            value={value || 'Automatic'}
            chevron
            render={press(() => {
              setPicking(true);
            })}
          />
        </Group>
      )}
      <TextSetting
        key={d.me.handle}
        title="Your @handle"
        value={d.me.handle}
        placeholder="you"
        footer="How people @mention you."
        clean={handleOf}
        problem={(v) => (v === '' || HANDLE.test(v) ? '' : HANDLE_RULE)}
        onSave={(handle) => act('set-handle', { handle })}
      />
      <Group>
        {d.board.kind === 'team' && (
          <Row
            icon={<GlyphTile icon="people" />}
            title="Members"
            value={plural(d.members.length, 'member')}
            chevron
            render={page(`${home}/members`)}
          />
        )}
        <Row icon={<GlyphTile icon="archive" />} title="Archived issues" chevron render={page(`${home}/archived`)} />
      </Group>
      {owner && (
        <Group header="Customize">
          <Row
            icon={<GlyphTile icon="key" />}
            title="Key and details"
            value={d.board.key}
            chevron
            render={page(`${home}/details`)}
          />
          <Row
            icon={<GlyphTile icon="library" />}
            title="Projects"
            value={plural(d.projects.length, 'project')}
            chevron
            render={page(`${home}/projects`)}
          />
          <Row
            icon={<GlyphTile icon="board" />}
            title="Statuses"
            value={plural(d.statuses.length, 'status', 'statuses')}
            chevron
            render={page(`${home}/statuses`)}
          />
          <Row
            icon={<GlyphTile icon="tag" />}
            title="Labels"
            value={plural(d.labels.length, 'label')}
            chevron
            render={page(`${home}/labels`)}
          />
        </Group>
      )}
      {owner && (
        <PickerSheet
          open={picking}
          onOpenChange={setPicking}
          title="Repository"
          placeholder="Find a repository…"
          value={value}
          items={[
            { value: '', label: 'Automatic: the agent picks', hint: AUTOMATIC, icon: <Icon name="sparkle" /> },
            ...folders.map((r) => ({
              value: r.folder,
              label: r.folder,
              hint: r.github || undefined,
              icon: <Icon name="branch" />,
            })),
            ...(missing
              ? [{ value: repo, label: repo, hint: 'Not in the workspace', icon: <Icon name="alert" /> }]
              : []),
          ]}
          onPick={(next) => next !== value && void act('set-pipeline', { board: d.board.id, pipeline: { repo: next } })}
        />
      )}
    </>
  );
}

/** The board's key, description and estimates, and archiving or deleting it: its owners'. */
function Details({ d, act }: { d: DocketBoard; act: DocketAct }) {
  const navigate = useNavigate();
  const archive = useArchiveBoard();
  const [deleting, setDeleting] = useState(false);
  const edit = (values: Record<string, unknown>) => act('edit-board', { board: d.board.id, ...values });
  return (
    <>
      <TextSetting
        key={d.board.key}
        title="Key"
        value={d.board.key}
        placeholder="ENG"
        footer={`Issues are ${d.board.key}-1, ${d.board.key}-2… Old links keep working.`}
        clean={(v) => v.toUpperCase()}
        problem={(v) => (BOARD_KEY.test(v) ? '' : 'A capital letter, then up to 9 capitals or digits.')}
        onSave={async (key) => {
          // the board's address is its key
          if (await edit({ key })) void navigate(`/docket/${key}/settings/details`, { replace: true });
        }}
      />
      <TextSetting
        key={d.board.description}
        title="Description"
        value={d.board.description}
        placeholder="What it is for"
        footer="Shown under its name."
        onSave={(description) => edit({ description })}
      />
      <Group footer="The scale on issues.">
        <Row
          icon={<GlyphTile icon="hash" />}
          title="Estimates"
          trailing={
            <ChipMenu
              label="Estimates"
              value={d.board.estimates}
              options={ESTIMATES.map((e) => ({
                value: e.value,
                label: e.value === 'off' ? e.label : `${e.label} (${e.help})`,
                short: e.label,
              }))}
              onChange={(estimates) => void edit({ estimates })}
            />
          }
        />
      </Group>
      <Group
        header="Advanced"
        footer="Archived, it leaves everyone’s boards until an owner restores it. Deleted, it goes for good with everything on it."
      >
        <Row variant="destructive" title="Archive board…" render={press(() => void archive(d.board))} />
        <Row
          variant="destructive"
          title="Delete board…"
          render={press(() => {
            setDeleting(true);
          })}
        />
      </Group>
      <DeleteBoard
        board={deleting ? doomedOf(d) : null}
        onClose={() => {
          setDeleting(false);
        }}
      />
    </>
  );
}

/** A number setting with − and +. */
function Stepper({
  label,
  value,
  min,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  onChange: (n: number) => unknown;
}) {
  return (
    <Inline gap="sm">
      <Button
        variant="circle"
        size="sm"
        aria-label={`Fewer ${label.toLowerCase()}`}
        disabled={value <= min}
        onClick={() => void onChange(value - 1)}
      >
        <Icon name="down" />
      </Button>
      <output aria-label={label}>
        <Text variant="headline">{String(value)}</Text>
      </output>
      <Button
        variant="circle"
        size="sm"
        aria-label={`More ${label.toLowerCase()}`}
        disabled={value >= 10}
        onClick={() => void onChange(value + 1)}
      >
        <Icon name="up" />
      </Button>
    </Inline>
  );
}

/** Agents: on or off, one question with three answers, then each setting and the viewer's companions. A non-owner reads
 * how the board is set and writes their companions. */
function AgentsSection({ d, act, home }: { d: DocketBoard; act: DocketAct; home: string }) {
  const p = d.board.pipeline;
  const owner = d.board.role === 'owner';
  const set = (pipeline: Partial<DocketPipeline>) => act('set-pipeline', { board: d.board.id, pipeline });
  const agents = d.me.agents;
  const companions = (
    <Group header="Companions" footer="Roles you write for your agents: @mention one on an issue and it answers there.">
      <Row icon={<GlyphTile icon="sparkle" />} title="Your companions" chevron render={page(`${home}/companions`)} />
    </Group>
  );
  if (!owner)
    return (
      <>
        <Group footer="Its owners set this.">
          <Row
            icon={<GlyphTile icon="bot" />}
            title={p.on ? presetSummary(p) : 'Agents only answer @mentions here.'}
            wrap
          />
        </Group>
        {companions}
      </>
    );
  return (
    <>
      <Group footer={p.on ? undefined : 'Off: they only answer @mentions.'}>
        <SwitchRow
          icon={<GlyphTile icon="bot" />}
          title="Agents work here"
          checked={p.on}
          onCheckedChange={(on) => void set({ on })}
        />
        {p.on && (
          <SwitchRow
            icon={<GlyphTile icon="play" />}
            title="Pick up Ready issues automatically"
            checked={p.autoPickup}
            onCheckedChange={(autoPickup) => void set({ autoPickup })}
          />
        )}
        {p.on && p.autoPickup && agents.length > 1 && (
          <Row
            icon={<GlyphTile icon="bot" />}
            title="Agent"
            trailing={
              <ChipMenu
                label="Agent"
                value={p.agent || (agents[0] ?? '')}
                options={agents.map((a) => ({ value: a, label: a }))}
                onChange={(agent) => void set({ agent })}
              />
            }
          />
        )}
      </Group>
      {p.on && (
        <Group header="How much do agents do on their own?" footer={presetSummary(p)}>
          <Row
            title={
              <SegmentedControl
                aria-label="How much do agents do on their own?"
                value={presetOf(p)}
                onValueChange={(v) => {
                  const k = PRESET_ORDER.find((x) => x === v);
                  if (k) void set(PRESETS[k]);
                }}
              >
                {PRESET_ORDER.map((k) => (
                  <SegmentedControlItem key={k} value={k}>
                    {PRESET_LABEL[k]}
                  </SegmentedControlItem>
                ))}
              </SegmentedControl>
            }
          />
        </Group>
      )}
      {p.on && (
        <Group header="Fine-tune">
          <Row
            title="Starting"
            detail="Auto: starts what is in Ready. Ask: waits for you."
            wrap
            trailing={
              <ChipMenu
                label="Starting"
                value={p.start}
                options={[
                  { value: 'auto', label: 'Auto' },
                  { value: 'ask', label: 'Ask' },
                ]}
                onChange={(start) => void set({ start })}
              />
            }
          />
          <Row
            title="OK on plans"
            detail="Risky: auth, migrations, infra, secrets, dependencies, deploys."
            wrap
            trailing={
              <ChipMenu
                label="OK on plans"
                value={p.plans}
                options={[
                  { value: 'always', label: 'Always' },
                  { value: 'risky', label: 'Risky' },
                  { value: 'never', label: 'Never' },
                ]}
                onChange={(plans) => void set({ plans })}
              />
            }
          />
          <Row
            title="Merging"
            detail="Ask: waits for your OK, 6 s to undo. Low risk: clean, green PRs merge alone. Never: people merge."
            wrap
            trailing={
              <ChipMenu
                label="Merging"
                value={p.merge}
                options={[
                  { value: 'ask', label: 'Ask' },
                  { value: 'low_risk', label: 'Low risk' },
                  { value: 'never', label: 'Never' },
                ]}
                onChange={(merge) => void set({ merge })}
              />
            }
          />
          <Row
            title="Fix rounds"
            detail="Review rounds before it asks you."
            trailing={<Stepper label="Fix rounds" value={p.rounds} min={0} onChange={(rounds) => set({ rounds })} />}
          />
        </Group>
      )}
      {p.on && (
        <Group footer="Per agent on this board. More runs at once use more of the agent's usage limit and memory.">
          <Row
            title="Runs at once"
            trailing={<Stepper label="Runs at once" value={p.wip} min={1} onChange={(wip) => set({ wip })} />}
          />
        </Group>
      )}
      {companions}
    </>
  );
}

/** The board's projects: a name and the repository its issues are worked in. */
function ProjectsEditor({ d, act }: { d: DocketBoard; act: DocketAct }) {
  const [draft, setDraft] = useState<(DocketProject & { key: string })[] | null>(null);
  const [error, setError] = useState('');
  const rows = draft ?? d.projects.map((p) => ({ ...p, key: p.id }));
  const problem = draft?.some((p) => !p.name.trim()) ? 'Every project needs a name.' : '';
  const edit = (next: typeof rows) => {
    setDraft(next);
    setError('');
  };
  const save = async () => {
    try {
      const projects = rows.map((p) => ({ ...(p.id ? { id: p.id } : {}), name: p.name.trim(), repo: p.repo.trim() }));
      if (await act('set-projects', { board: d.board.id, projects }, { rethrow: true })) setDraft(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <>
      <Group footer="A project names the repository its issues are worked in. Without one an issue uses the board's repository.">
        {rows.length === 0 && <Row title="No projects yet." />}
        {rows.map((p) => {
          const name = p.name || 'the new project';
          return (
            <Row
              key={p.key}
              icon={<GlyphTile icon="library" />}
              title={
                <TextField
                  aria-label={`Name of ${name}`}
                  placeholder="Web app"
                  value={p.name}
                  onChange={(e) => {
                    edit(rows.map((x) => (x.key === p.key ? { ...x, name: e.target.value } : x)));
                  }}
                />
              }
              detail={
                <TextField
                  aria-label={`Repository of ${name}`}
                  placeholder="acme/web"
                  value={p.repo}
                  onChange={(e) => {
                    edit(rows.map((x) => (x.key === p.key ? { ...x, repo: e.target.value } : x)));
                  }}
                />
              }
              trailing={
                <RowMenu
                  label={`More for ${name}`}
                  actions={[
                    {
                      label: `Remove ${name}`,
                      icon: 'trash',
                      danger: true,
                      onSelect: () => {
                        edit(rows.filter((x) => x.key !== p.key));
                      },
                    },
                  ]}
                />
              }
            />
          );
        })}
        <Row
          variant="action"
          icon={<Icon name="plus" />}
          title="Add a project"
          render={press(() => {
            edit([...rows, { id: '', name: '', repo: '', key: `new-${randomUuid()}` }]);
          })}
        />
      </Group>
      {(draft !== null || !!error) && (
        <SaveBar
          what="projects"
          problem={error || problem}
          onDiscard={() => {
            setDraft(null);
            setError('');
          }}
          onSave={save}
          disabled={!draft || !!problem}
        />
      )}
    </>
  );
}

/** The board's workflow, like Linear's: statuses by type, each with a colour, a name and maybe a role; saved whole. */
function StatusesEditor({ d, act }: { d: DocketBoard; act: DocketAct }) {
  const { confirm } = useFeedback();
  const [draft, setDraft] = useState<StatusRow[] | null>(null);
  const [error, setError] = useState('');
  const [coloring, setColoring] = useState<string | null>(null);
  const rows = draft ?? rowsOf(d.statuses);
  const problem = draft ? statusProblem(draft) : '';
  const count = (id: string) => d.statuses.find((s) => s.id === id)?.count ?? 0;
  const edit = (next: StatusRow[]) => {
    setDraft(next);
    setError('');
  };
  const save = async () => {
    try {
      if (await act('set-statuses', statusesBody(d.board.id, rows), { rethrow: true })) setDraft(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const remove = async (r: StatusRow) => {
    const to = movesTo(rows, r.key)?.name ?? 'another status';
    const n = r.id ? count(r.id) : 0;
    const where = n ? `Its ${plural(n, 'issue')} move to ${to} when you save.` : `Issues in it would move to ${to}.`;
    if (await confirm(`Delete ${r.name || 'this status'}? ${where}`, { action: 'Delete', danger: true }))
      edit(removeStatus(rows, r.key));
  };
  const takeLinear = async () => {
    const ok = await confirm(
      "Use Linear's workflow? The board's statuses become your team's states. The agents' roles stay on statuses of their type, and issues in a removed status move to one of the same type.",
      { action: 'Use it' },
    );
    if (ok && (await act('linear-states', { board: d.board.id }))) setDraft(null);
  };
  const colored = rows.find((r) => r.key === coloring);
  return (
    <>
      <Group footer="Statuses are grouped by type, like Linear's. The tagged ones are where agents start, work, have PRs reviewed and put finished work: move a tag to another status of its type.">
        {d.board.linear.state === 'ok' && (
          <Row
            variant="action"
            icon={<Icon name="library" />}
            title="Use Linear's workflow"
            render={press(() => void takeLinear())}
          />
        )}
      </Group>
      {STATUS_TYPES.map((type) => {
        const group = rows.filter((r) => r.type === type);
        return (
          <Group key={type} header={TYPE_NAME[type]}>
            <Sortable
              label={`${TYPE_NAME[type]} statuses`}
              order={group.map((r) => r.key)}
              names={(k) => rows.find((r) => r.key === k)?.name ?? k}
              onReorder={(order) => {
                edit(reorder(rows, type, order));
              }}
            >
              {(key) => {
                const r = rows.find((x) => x.key === key);
                if (!r) return null;
                const was = d.statuses.find((s) => s.id === r.id)?.name ?? (r.name.trim() || 'new status');
                const targets = roleTargets(rows, key);
                return (
                  <Row
                    icon={
                      <Button
                        variant="circle"
                        size="sm"
                        bare
                        aria-label={`Colour of ${was}: ${colorName(r.color)}`}
                        onClick={() => {
                          setColoring(r.key);
                        }}
                      >
                        <LabelDot color={r.color} />
                      </Button>
                    }
                    title={
                      <TextField
                        aria-label={`Name of ${was}`}
                        value={r.name}
                        onChange={(e) => {
                          edit(rows.map((x) => (x.key === key ? { ...x, name: e.target.value } : x)));
                        }}
                      />
                    }
                    detail={
                      r.role ? (
                        targets.length > 1 ? (
                          <ChipMenu
                            label={ROLE_TAG[r.role]}
                            value={r.key}
                            options={targets.map((t) => ({ value: t.key, label: t.name.trim() || 'Unnamed status' }))}
                            onChange={(to) => {
                              if (r.role) edit(moveRole(rows, r.role, to));
                            }}
                          />
                        ) : (
                          <Tag>{ROLE_TAG[r.role]}</Tag>
                        )
                      ) : undefined
                    }
                    trailing={
                      <Inline gap="sm">
                        <RowMenu
                          label={`More for ${was}`}
                          actions={[
                            {
                              label: r.role ? `Delete (move "${ROLE_TAG[r.role]}" first)` : `Delete ${was}`,
                              icon: 'trash',
                              danger: true,
                              disabled: !!r.role,
                              onSelect: () => void remove(r),
                            },
                          ]}
                        />
                        <SortHandle item={r.key} label={`Move ${was}`} />
                      </Inline>
                    }
                  />
                );
              }}
            </Sortable>
            <Row
              variant="action"
              icon={<Icon name="plus" />}
              title={`Add a ${TYPE_NAME[type].toLowerCase()} status`}
              render={press(() => {
                edit(addStatus(rows, type, `new-${randomUuid()}`));
              })}
            />
          </Group>
        );
      })}
      {(draft !== null || !!error) && (
        <SaveBar
          what="statuses"
          problem={error || problem}
          onDiscard={() => {
            setDraft(null);
            setError('');
          }}
          onSave={save}
          disabled={!draft || !!problem}
        />
      )}
      <PickerSheet
        open={!!colored}
        onOpenChange={(o) => {
          if (!o) setColoring(null);
        }}
        title={colored ? `Colour of ${colored.name || 'the status'}` : 'Colour'}
        value={colored?.color.toLowerCase()}
        items={PALETTE.map((c) => ({ value: c.color, label: c.name, icon: <LabelDot color={c.color} /> }))}
        onPick={(color) => {
          if (colored) edit(rows.map((x) => (x.key === colored.key ? { ...x, color } : x)));
        }}
      />
    </>
  );
}

interface LabelRow extends DocketLabel {
  key: string;
}

/** The board's labels and their colours; renaming or removing one changes the list, not the issues that carry it. */
function LabelsEditor({ d, act }: { d: DocketBoard; act: DocketAct }) {
  const saved = d.labels.map((l) => ({ ...l, key: l.name }));
  const [draft, setDraft] = useState<LabelRow[] | null>(null);
  const [error, setError] = useState('');
  const [coloring, setColoring] = useState<string | null>(null);
  const rows = draft ?? saved;
  const names = rows.map((l) => l.name.trim().toLowerCase());
  const problem = !draft
    ? ''
    : names.some((n) => !n)
      ? 'Every label needs a name.'
      : names.some((n, i) => names.indexOf(n) !== i)
        ? 'Two labels have the same name.'
        : '';
  const edit = (next: LabelRow[]) => {
    setDraft(next);
    setError('');
  };
  const save = async () => {
    try {
      const labels = rows.map((l) => ({ name: l.name.trim(), color: l.color }));
      if (await act('set-labels', { board: d.board.id, labels }, { rethrow: true })) setDraft(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const colored = rows.find((r) => r.key === coloring);
  return (
    <>
      <Group footer="Renaming or removing a label here changes the list, not the issues that carry it.">
        {rows.length === 0 && <Row title="No labels yet." />}
        {rows.map((l) => {
          const was = l.key.startsWith('new-') ? 'new label' : l.key;
          return (
            <Row
              key={l.key}
              icon={
                <Button
                  variant="circle"
                  size="sm"
                  bare
                  aria-label={`Colour of ${was}: ${colorName(l.color)}`}
                  onClick={() => {
                    setColoring(l.key);
                  }}
                >
                  <LabelDot color={l.color} />
                </Button>
              }
              title={
                <TextField
                  aria-label={`Name of ${was}`}
                  placeholder="Label"
                  value={l.name}
                  onChange={(e) => {
                    edit(rows.map((x) => (x.key === l.key ? { ...x, name: e.target.value } : x)));
                  }}
                />
              }
              trailing={
                <RowMenu
                  label={`More for ${was}`}
                  actions={[
                    {
                      label: `Remove ${was}`,
                      icon: 'trash',
                      danger: true,
                      onSelect: () => {
                        edit(rows.filter((x) => x.key !== l.key));
                      },
                    },
                  ]}
                />
              }
            />
          );
        })}
        <Row
          variant="action"
          icon={<Icon name="plus" />}
          title="Add a label"
          render={press(() => {
            edit([...rows, { name: '', color: PALETTE[3]?.color ?? '', key: `new-${randomUuid()}` }]);
          })}
        />
      </Group>
      {(draft !== null || !!error) && (
        <SaveBar
          what="labels"
          problem={error || problem}
          onDiscard={() => {
            setDraft(null);
            setError('');
          }}
          onSave={save}
          disabled={!draft || !!problem}
        />
      )}
      <PickerSheet
        open={!!colored}
        onOpenChange={(o) => {
          if (!o) setColoring(null);
        }}
        title={colored ? `Colour of ${colored.name || 'the label'}` : 'Colour'}
        value={colored?.color.toLowerCase()}
        items={PALETTE.map((c) => ({ value: c.color, label: c.name, icon: <LabelDot color={c.color} /> }))}
        onPick={(color) => {
          if (colored) edit(rows.map((x) => (x.key === colored.key ? { ...x, color } : x)));
        }}
      />
    </>
  );
}

/** Linear, optional per board: a key (kept by Docket, never shown again), then the team, the label and comments. */
function LinearSection({ d, act }: { d: DocketBoard; act: DocketAct }) {
  const l = d.board.linear;
  // a key Docket took shows as the teams it sees (or a sync on)
  const keySaved = l.state !== 'off' || l.teams.length > 0;
  const set = (values: { on?: boolean; team?: string; label?: string; comments?: boolean }) =>
    act('linear-settings', {
      board: d.board.id,
      on: l.state !== 'off',
      team: l.team,
      label: l.label,
      comments: l.comments,
      ...values,
    });
  const resyncing = resyncLine(l);
  const repaired =
    l.repair.state === 'done'
      ? `Re-synced ${ago(l.repair.at)}: ${plural(l.repair.changed, 'issue')} corrected.`
      : l.repair.state === 'error'
        ? l.repair.note || 'The re-sync stopped.'
        : '';
  return (
    <>
      <Group
        footer={
          l.state === 'ok'
            ? `Synced with ${l.team}${l.me ? ` as ${l.me}` : ''}${l.at ? `, last ${ago(l.at)}` : ''}. The team's issues show here and changes go both ways.`
            : l.note || 'Optional: without Linear the board works on its own.'
        }
      >
        <LinearKey saved={keySaved} board={d.board.id} act={act} />
      </Group>
      {resyncing && (
        <Group>
          <Row
            icon={<GlyphTile icon="restart" tone="info" />}
            title={<output>{`${resyncing} · ${plural(l.repair.changed, 'issue')} corrected so far`}</output>}
            wrap
          />
        </Group>
      )}
      {keySaved && (
        <>
          <Group footer="On: issues and comments go both ways. Off: the board keeps what it has.">
            <Row
              icon={<GlyphTile icon="people" />}
              title="Team"
              trailing={
                <ChipMenu
                  label="Team"
                  value={l.team}
                  options={[
                    ...(l.team ? [] : [{ value: '', label: 'Pick a team' }]),
                    ...l.teams.map((t) => ({ value: t.key, label: `${t.name} (${t.key})` })),
                  ]}
                  onChange={(team) => team && void set({ team, on: true })}
                />
              }
            />
            <SwitchRow
              icon={<GlyphTile icon="restart" />}
              title="Sync with Linear"
              checked={l.state !== 'off'}
              onCheckedChange={(on) => void set({ on })}
            />
            <SwitchRow
              icon={<GlyphTile icon="chat" />}
              title="Status comments"
              checked={l.comments}
              onCheckedChange={(comments) => void set({ comments })}
            />
          </Group>
          <TextSetting
            key={l.label}
            title="Label"
            value={l.label}
            placeholder="docket"
            footer="Only the team's issues with this label come in. Empty: all of them."
            onSave={(label) => set({ label })}
          />
          {l.state === 'ok' && (
            <Group
              footer={`${repaired || 'Reads every linked issue from Linear again and corrects what differs.'} Runs by itself every 6 hours.`}
            >
              <Row
                variant="action"
                icon={<Icon name="restart" />}
                title={resyncing ? 'Re-syncing…' : 'Re-sync all issues'}
                render={press(() => void act('linear-resync', { board: d.board.id }))}
              />
            </Group>
          )}
        </>
      )}
    </>
  );
}

/** The key as a secret field: it says whether one is saved, never what it is. */
function LinearKey({ saved, board, act }: { saved: boolean; board: string; act: DocketAct }) {
  const [replacing, setReplacing] = useState(false);
  const [key, setKey] = useState('');
  if (saved && !replacing)
    return (
      <Row
        icon={<GlyphTile icon="key" tone="ok" />}
        title="API key"
        value="Saved"
        trailing={
          <RowMenu
            label="More for the API key"
            actions={[
              {
                label: 'Replace',
                icon: 'edit',
                onSelect: () => {
                  setReplacing(true);
                },
              },
              {
                label: 'Remove',
                icon: 'trash',
                danger: true,
                onSelect: () => void act('linear-key', { board, key: '' }),
              },
            ]}
          />
        }
      />
    );
  const save = async () => {
    if (key.trim() && (await act('linear-key', { board, key: key.trim() }))) {
      setKey('');
      setReplacing(false);
    }
  };
  return (
    <Row
      icon={<GlyphTile icon="key" />}
      title="API key"
      trailing={
        <Inline gap="sm">
          <TextField
            aria-label="Linear API key"
            type="password"
            placeholder="lin_api_…"
            value={key}
            onChange={(e) => {
              setKey(e.target.value);
            }}
            onKeyDown={(e) => e.key === 'Enter' && void save()}
          />
          <Button variant="tinted" size="sm" disabled={!key.trim()} onClick={() => void save()}>
            Save
          </Button>
        </Inline>
      }
    />
  );
}

const ROLES: DocketBoardRole[] = ['owner', 'member', 'viewer'];

/** A team board's people: its members and their roles (its owners change them, add people and answer the ones an
 * @mention asked in), and how far the viewer's own agents may go on it. */
function Members({ d, act }: { d: DocketBoard; act: DocketAct }) {
  const navigate = useNavigate();
  const { confirm } = useFeedback();
  const [adding, setAdding] = useState(false);
  const owner = d.board.role === 'owner';
  const board = d.board.id;
  const owners = d.members.filter((m) => m.role === 'owner').length;
  const remove = async (email: string, name: string) => {
    const self = email === d.me.email;
    const ok = await confirm(
      self
        ? `Leave ${d.board.name}? You stop seeing it until an owner adds you again.`
        : `Remove ${name} from ${d.board.name}? Issues assigned to them stay as they are.`,
      { action: self ? 'Leave' : 'Remove', danger: true },
    );
    if (ok && (await act('remove-member', { board, email })) && self) void navigate('/docket', { replace: true });
  };
  const level = (agent: string) => d.grants.find((g) => g.agent === agent && g.owner === d.me.email)?.level ?? 'none';
  return (
    <>
      {owner && d.invites.length > 0 && (
        <Group header="Asked in" footer="@mentioned here: let them in?">
          {d.invites.map((i) => (
            <Row
              key={i.email}
              icon={<PersonMark name={i.email} />}
              title={i.email}
              detail={`Mentioned by ${i.by} · ${ago(i.at)}`}
              trailing={
                <Inline gap="sm">
                  <Button
                    variant="plain"
                    size="sm"
                    onClick={() => void act('answer-invite', { board, email: i.email, accept: false })}
                  >
                    Not now
                  </Button>
                  <Button
                    variant="tinted"
                    size="sm"
                    onClick={() => void act('answer-invite', { board, email: i.email, accept: true, role: 'member' })}
                  >
                    Add
                  </Button>
                </Inline>
              }
            />
          ))}
        </Group>
      )}
      <Group
        header="Members"
        footer={
          owner
            ? d.people.length === 0
              ? 'Everyone on the cluster is on this board.'
              : undefined
            : ROLE_HELP[d.board.role]
        }
      >
        {d.members.map((m) => {
          const self = m.email === d.me.email;
          const lastOwner = m.role === 'owner' && owners === 1;
          return (
            <Row
              key={m.email}
              icon={<PersonMark name={m.name} />}
              title={self ? `${m.name} (you)` : m.name}
              detail={m.handle ? `@${m.handle}` : undefined}
              trailing={
                <Inline gap="sm">
                  {owner && !lastOwner ? (
                    <ChipMenu
                      label={`Role of ${m.name}`}
                      value={m.role}
                      options={ROLES.map((r) => ({ value: r, label: ROLE_LABEL[r] }))}
                      onChange={(role) => void act('set-member', { board, email: m.email, role })}
                    />
                  ) : (
                    <Tag>{ROLE_LABEL[m.role]}</Tag>
                  )}
                  {(owner || self) && !lastOwner && (
                    <RowMenu
                      label={`More for ${m.name}`}
                      actions={[
                        {
                          label: self ? 'Leave the board' : `Remove ${m.name}`,
                          icon: 'trash',
                          danger: true,
                          onSelect: () => void remove(m.email, m.name),
                        },
                      ]}
                    />
                  )}
                </Inline>
              }
            />
          );
        })}
        {owner && d.people.length > 0 && (
          <Row
            variant="action"
            icon={<Icon name="plus" />}
            title="Add a person"
            render={press(() => {
              setAdding(true);
            })}
          />
        )}
      </Group>
      {owner && (
        <Group header="Roles">
          {ROLES.map((r) => (
            <Row key={r} title={ROLE_LABEL[r]} detail={ROLE_HELP[r]} wrap />
          ))}
        </Group>
      )}
      {d.me.agents.length > 0 && (
        <Group
          header="Your agents here"
          footer="What your agents may do here on their own. Issues assigned to your agent are worked either way."
        >
          {d.me.agents.map((agent) => (
            <Row
              key={agent}
              icon={<AgentMark name={agent} size="small" />}
              title={agent}
              trailing={
                <ChipMenu
                  label={`What ${agent} may do here`}
                  value={level(agent)}
                  options={[
                    { value: 'none', label: 'Nothing' },
                    { value: 'read', label: 'Read' },
                    ...(d.board.role === 'viewer' ? [] : [{ value: 'work', label: 'Work' }]),
                  ]}
                  onChange={(v) => void act('set-grant', { board, agent, level: v })}
                />
              }
            />
          ))}
        </Group>
      )}
      <PickerSheet
        open={adding}
        onOpenChange={setAdding}
        title="Add a person"
        placeholder="Find a person…"
        items={d.people.map((p) => ({
          value: p.email,
          label: p.name,
          hint: p.handle ? `@${p.handle}` : undefined,
          icon: <PersonMark name={p.name} />,
          keywords: [p.email, p.handle],
        }))}
        onPick={(email) => void act('set-member', { board, email, role: 'member' })}
      />
    </>
  );
}

/** A board's archived issues: who archived each and when, and Unarchive to bring one back as it was (one Linear
 * archived comes back from Linear). A viewer sees them only. */
function Archived({ d, act }: { d: DocketBoard; act: DocketAct }) {
  const list = useDocketArchived(d.board.id);
  const [busy, setBusy] = useState('');
  const canWork = d.board.role !== 'viewer';
  const unarchive = async (id: string) => {
    setBusy(id);
    await act('unarchive-issue', { issue: id });
    await list.refetch();
    setBusy('');
  };
  if (list.isPending) return <SkeletonRows count={5} />;
  if (list.isError)
    return (
      <EmptyState icon={<Icon name="alert" />} tone="warn" title="Couldn’t read the archive">
        {list.error.message}
      </EmptyState>
    );
  if (!list.data.issues.length)
    return (
      <EmptyState icon={<Icon name="archive" />} title="Nothing archived">
        Archived issues show here, to bring back.
      </EmptyState>
    );
  return (
    <Group>
      {list.data.issues.map((i) => (
        <Row
          key={i.id}
          icon={<GlyphTile icon="archive" />}
          title={i.title}
          detail={`${i.identifier} · ${i.linear ? 'Archived in Linear' : `Archived${i.by ? ` by ${i.by}` : ''}`} · ${ago(i.at)}`}
          trailing={
            canWork && !i.linear ? (
              <Button variant="gray" size="sm" disabled={busy !== ''} onClick={() => void unarchive(i.id)}>
                Unarchive
              </Button>
            ) : undefined
          }
        />
      ))}
    </Group>
  );
}
