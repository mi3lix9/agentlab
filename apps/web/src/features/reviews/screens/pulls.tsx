import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { openOutside } from '@/shared/api/embed';
import { useCompanionPoll, usePullsRefresh, useWatches } from '@/shared/api/queries';
import type { AgentWatch as Watch } from '@agentlab/core/hub-agents';
import type { Companion, Pull, ReviewDetail } from '@agentlab/core/hub-companions';
import { SIGNIN_LABEL, resumesLabel } from '@/shared/utils/companion';
import { ago, plural, thousands } from '@/shared/utils/format';
import {
  arrange,
  ciWord,
  FILTERS,
  inLens,
  LENSES,
  outdated,
  planLine,
  pullKey,
  reviewLabel,
  reviewState,
  sectionsOf,
  SORTS,
  sizeLine,
  namedWait,
  waitWords,
  watchesByPull,
  watchState,
  type PullFilter,
  type PullLens,
  type PullSort,
} from '@/features/reviews/utils/pulls';
import {
  ChipRow,
  EmptyState,
  Footnote,
  Group,
  Icon,
  Kbd,
  Progress,
  Row,
  SearchField,
  Spinner,
  type Tone,
  BarButton,
  ChipMenu,
  Console,
  GlyphTile,
  link,
  page,
  PageSheet,
  press,
  RowChipGroup,
  SelectionBar,
  type RowAction,
  Screen,
  Stack,
  Text,
  useNow,
  useWide,
} from '@agentlab/ui';
import { Markdown } from '@/shared/components/Markdown';
import { useAct } from '@/shared/hooks/act';
import { useShell } from '@/shared/hooks/shell';
import { stopLabel, useStopTask } from '@/features/tasks';
import { PullRow } from '@/features/reviews/components/PullRow';
import { usePullKeys } from '@/features/reviews/hooks/usePullKeys';
import { selectRange, toggleIn } from '@/shared/utils/selection';

const PAGE = 10;

// what an empty lens says: its title, and what will show there
const EMPTY: Record<Exclude<PullLens, 'all'>, [string, string]> = {
  needs: [
    'Nothing waits on your review',
    'Pull requests from others with no review yet, or new commits, show up here.',
  ],
  watching: ['No watches running', 'Watch a pull request to production and it shows up here while it runs.'],
  mine: ['None of these are yours', 'Pull requests you opened show up here.'],
};

/** The rows picked for watching together: who is, whether a pick is under way, and a row's box pressed. */
interface Picked {
  ids: string[];
  picking: boolean;
  onPick: (id: string, shift: boolean) => void;
}

interface RowProps {
  p: Pull;
  name: string;
  /** The companion's agent when the viewer owns it, who may watch a PR through its release; '' otherwise. */
  agent: string;
  watch: Watch | undefined;
  wide: boolean;
  now: number;
  first: boolean;
  picked: Picked;
  onOpen: (p: Pull) => void;
}

/** One pull request's row, with the review and watch it can start from there. */
function PullItem({ p, name, agent, watch, wide, now, first, picked, onOpen }: RowProps) {
  const act = useAct();
  const navigate = useNavigate();
  const r = p.review;
  // the review task shown at click time; "Starting…" until a newer one is queued or running
  const [clickedOver, setClickedOver] = useState<string | null>(null);
  const [watching, setWatching] = useState(false);
  const starting = clickedOver !== null && r?.status !== 'queued' && (r?.task ?? '') === clickedOver;
  useCompanionPoll(name, starting, () => {
    setClickedOver(null);
  });
  const start = useCallback(async () => {
    setClickedOver(r?.task ?? '');
    if (!(await act(`/api/companions/${name}/review`, { pr: p.id }, { quiet: true }))) setClickedOver(null);
  }, [act, name, p.id, r?.task]);
  const watchIt = useCallback(async () => {
    setWatching(true);
    await act(`/api/agents/${agent}/watches/start`, { pr: p.url });
    setWatching(false);
  }, [act, agent, p.url]);
  const label = starting ? null : reviewLabel(p);
  const canWatch = !!agent && !watch;
  const open = r
    ? () => {
        onOpen(p);
      }
    : undefined;
  const watchTo = watch ? `/agents/${agent}#watches` : '';
  const actions: RowAction[] = [
    {
      label: 'Show the review',
      icon: 'info',
      onSelect: () => {
        onOpen(p);
      },
      disabled: !r,
    },
    ...(label ? [{ label, icon: 'restart', onSelect: () => void start() }] : []),
    ...(r?.t3
      ? [{ label: 'Open the review chat', icon: 'terminal', onSelect: () => window.open(r.t3, '_blank', 'noopener') }]
      : []),
    ...(canWatch ? [{ label: 'Watch to production', icon: 'eye', onSelect: () => void watchIt() }] : []),
    ...(watch ? [{ label: 'Show the watch', icon: 'eye', onSelect: () => void navigate(watchTo) }] : []),
    {
      label: 'Open on GitHub',
      icon: 'globe',
      onSelect: () => {
        openOutside(p.url);
      },
    },
  ];
  return (
    <PullRow
      p={p}
      wide={wide}
      first={first}
      ci={ciWord(p)}
      review={reviewState(p, starting)}
      watch={watch ? watchState(watch, now) : null}
      watchTo={watchTo}
      reviewLabel={label}
      canWatch={canWatch}
      busy={starting || watching}
      actions={actions}
      onOpen={open}
      onReview={() => void start()}
      onWatch={() => void watchIt()}
      pick={
        canWatch
          ? {
              picked: picked.ids.includes(p.id),
              picking: picked.picking,
              onPick: (shift) => {
                picked.onPick(p.id, shift);
              },
            }
          : null
      }
    />
  );
}

/** The reviews asked for together: one line and a bar until the last is done. */
function Batch({ items }: { items: Pull[] }) {
  const run = items.flatMap((p) =>
    p.review?.run
      ? [
          {
            ...p.review.run,
            status: p.review.status,
            outcome: p.review.outcome,
            resumes: p.review.resumes_at,
            signin: Boolean(p.review.signin),
            number: p.number,
            title: p.title,
          },
        ]
      : [],
  );
  if (run.length < 2) return null;
  run.sort((a, b) => a.n - b.n);
  const done = run.filter((r) => r.done).length;
  const all = done === run.length;
  const current = run.find((r) => !r.done && (r.status === 'working' || r.status === 'waiting'));
  const paused = run.filter((r) => !r.done && r.status === 'paused');
  const next = run.find((r) => !r.done && r.status === 'queued');
  const resumes = Math.max(0, ...paused.map((r) => r.resumes ?? 0));
  const now = all
    ? 'Each result is on its pull request below'
    : current
      ? `Now #${current.number} ${current.title}`
      : paused.length
        ? `${paused.length} paused · ${paused.some((r) => r.signin) ? SIGNIN_LABEL : resumesLabel(resumes)}`
        : next
          ? `#${next.number}: ${next.outcome.toLowerCase()}`
          : 'Starting the next review';
  return (
    <Group>
      <Row
        icon={
          all ? <GlyphTile icon="check" tone="ok" /> : current ? <Spinner /> : <GlyphTile icon="clock" tone="warn" />
        }
        title={
          <Progress
            value={Math.round((100 * done) / run.length)}
            label={
              all
                ? `All ${run.length} reviews done`
                : `Reviewing ${plural(run.length, 'pull request')} · ${done} of ${run.length} done`
            }
          />
        }
        detail={now}
      />
    </Group>
  );
}

/** `title`: left off when the page has one section, which the chips above already name. */
function PullGroup({
  title,
  items,
  watches,
  ...row
}: {
  title?: string;
  items: Pull[];
  watches: ReadonlyMap<string, Watch>;
} & Pick<RowProps, 'name' | 'agent' | 'wide' | 'now' | 'picked' | 'onOpen'>) {
  const [shown, setShown] = useState(PAGE);
  if (!items.length) return null;
  return (
    <Group header={title && `${title} · ${items.length}`}>
      {items.slice(0, shown).map((p, i) => (
        <PullItem key={p.id} p={p} watch={watches.get(pullKey(p))} first={i === 0} {...row} />
      ))}
      {items.length > shown && (
        <Row
          title={`Show ${Math.min(PAGE, items.length - shown)} more`}
          variant="action"
          render={press(() => {
            setShown((n) => n + PAGE);
          })}
        />
      )}
    </Group>
  );
}

const QA_WORD: Record<string, [string, Tone]> = {
  pass: ['QA passed', 'ok'],
  fail: ['QA found problems', 'bad'],
  partial: ['QA partly verified', 'warn'],
  skipped: ['QA skipped: nothing runnable changed', 'idle'],
  waiting: ['QA runs once nothing blocks', 'idle'],
};

function reviewLine(p: Pull): [string, Tone] {
  const r = p.review;
  const c = r?.counts;
  if (p.outcome === 'blocking') return [`Changes requested · ${plural(c?.blocking ?? 0, 'blocking finding')}`, 'bad'];
  if (p.outcome === 'findings') return [plural((c?.findings ?? 0) || (c?.open ?? 0), 'finding'), 'warn'];
  if (p.outcome === 'clean') return ['Approved · no findings', 'ok'];
  if (p.outcome === 'reviewing' && r?.status === 'paused' && r.signin)
    return ['Paused until you sign in again', 'warn'];
  if (p.outcome === 'reviewing' && r?.status === 'paused')
    return [`Paused for the usage limit · ${resumesLabel(r.resumes_at)}`, 'warn'];
  if (p.outcome === 'reviewing' && r?.status === 'queued' && r.wait)
    return [namedWait(r) ? r.outcome : `Queued · ${waitWords(r.outcome)}`, 'info'];
  if (p.outcome === 'reviewing') return [r?.status === 'queued' ? 'Queued for review' : 'Being reviewed now', 'info'];
  if (p.outcome === 'failed') return ['The review failed', 'bad'];
  return [p.draft ? 'Draft · not reviewed yet' : 'Not reviewed yet', 'idle'];
}

/** A pull request's review in brief: the verdict, each finding with its place in the code, and QA. */
function ReviewSheet({ p, companion, onClose }: { p: Pull | null; companion: Companion; onClose: () => void }) {
  const stopTask = useStopTask(companion);
  const d: ReviewDetail | undefined = p?.review?.detail;
  const running = p?.outcome === 'reviewing' && p.review?.status !== 'queued' && !!p.review?.task;
  const [line, tone] = p ? reviewLine(p) : ['', 'idle' as Tone];
  const reviewed = p?.review?.at ? Date.parse(p.review.at) : 0;
  const qa = d?.qa.verdict ? (QA_WORD[d.qa.verdict] ?? [`QA: ${d.qa.verdict}`, 'idle']) : null;
  return (
    <PageSheet
      open={!!p}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={p ? `#${p.number} ${p.title}` : ''}
    >
      {p && (
        <Stack>
          <Group
            footer={`${p.author} · ${p.repo} · +${thousands(p.additions)} −${thousands(p.deletions)} · updated ${ago(Date.parse(p.updated))}`}
          >
            <Row
              icon={
                <GlyphTile
                  icon={tone === 'ok' ? 'check' : tone === 'bad' ? 'alert' : 'clock'}
                  tone={tone === 'idle' ? undefined : tone === 'accent' ? undefined : tone}
                />
              }
              title={line}
              detail={
                p.review?.status === 'done' && reviewed > 0
                  ? `reviewed ${ago(reviewed)}${outdated(p) ? ' · new commits since' : ''}`
                  : undefined
              }
            />
            {p.review?.plan && (
              <Row
                icon={<GlyphTile icon="info" />}
                title={planLine(p.review.plan)}
                detail={
                  <Text variant="footnote" tone="muted">
                    {sizeLine(p.review.plan)} · {p.review.plan.models}
                  </Text>
                }
                wrap
              />
            )}
          </Group>
          {d && d.findings.length > 0 && (
            <Group header={plural(d.findings.length, 'finding')}>
              {d.findings.map((f, i) => (
                <Row
                  key={`${f.path}:${f.line ?? 0}:${i}`}
                  icon={
                    <GlyphTile
                      icon={f.severity === 'blocking' ? 'alert' : 'info'}
                      tone={f.severity === 'blocking' ? 'bad' : 'warn'}
                    />
                  }
                  title={f.title}
                  wrap
                  detail={
                    <Stack gap="tight">
                      {f.path && (
                        <Text
                          variant="footnote"
                          tone="muted"
                        >{`${f.severity === 'blocking' ? 'Blocking' : 'Non-blocking'} · ${f.path}${f.line ? `:${f.start_line ? `${f.start_line}-` : ''}${f.line}` : ''}`}</Text>
                      )}
                      {f.excerpt && <Console label="The lines it is about">{f.excerpt}</Console>}
                      {f.body && <Text variant="footnote">{f.body}</Text>}
                    </Stack>
                  }
                  render={f.link ? link(f.link) : undefined}
                />
              ))}
            </Group>
          )}
          {qa && (
            <Group header="QA">
              <Row
                icon={<GlyphTile icon="check" tone={qa[1] === 'idle' || qa[1] === 'accent' ? undefined : qa[1]} />}
                title={qa[0]}
                detail={d?.qa.text || undefined}
                wrap
              />
            </Group>
          )}
          {!d && p.review?.status === 'done' && (
            <Group footer="The full review is on GitHub.">
              <Row title={p.review.outcome ? <Markdown text={p.review.outcome} inline /> : 'Reviewed.'} wrap />
            </Group>
          )}
          {running && companion.mine && (
            <Group>
              <Row
                icon={<GlyphTile icon="close" tone="bad" />}
                title={stopLabel('review')}
                variant="action"
                render={press(() => {
                  void stopTask(p.review?.task ?? '', 'review');
                })}
              />
            </Group>
          )}
          <Group>
            {p.review?.task && (
              <Row
                icon={<GlyphTile icon="clock" />}
                title="Open the trace"
                detail="Every step of this review, in order"
                chevron
                render={page(`/companions/${companion.name}/cases/${encodeURIComponent(p.review.task)}`)}
              />
            )}
            {(d?.review_url ?? p.review?.url) && (
              <Row
                icon={<GlyphTile icon="globe" />}
                title="Open the review on GitHub"
                chevron
                render={link(d?.review_url ?? p.review?.url ?? p.url)}
              />
            )}
            {d?.qa.url && (
              <Row icon={<GlyphTile icon="globe" />} title="Open the QA report" chevron render={link(d.qa.url)} />
            )}
            <Row icon={<GlyphTile icon="branch" />} title="Open the pull request" chevron render={link(p.url)} />
          </Group>
        </Stack>
      )}
    </PageSheet>
  );
}

/** Its open pull requests, with each review's state; `?pr=` opens one's review and `?filter=` picks an outcome. */
export function PullRequests({ d }: { d: Companion }) {
  const pulls = d.pulls;
  const name = d.name;
  const agent = d.mine ? d.profile : '';
  const [refreshing, refresh] = usePullsRefresh(name, pulls?.github.at ?? 0);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<PullSort>('updated');
  const [params, setParams] = useSearchParams();
  const [selected, setSelected] = useState<string[]>([]);
  const [anchor, setAnchor] = useState<string | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [starting, setStarting] = useState(false);
  const wide = useWide();
  const now = useNow();
  const act = useAct();
  const read = useWatches(agent, !!agent).data;
  const watches = useMemo(() => watchesByPull(read?.watches ?? []), [read]);
  const back = { label: d.display, to: `/companions/${name}` };
  const set = (key: string, value: string | null) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    // the review sheet takes its own history entry while it is up (shell/history), so back closes it
    setParams(next, { replace: true, preventScrollReset: true });
  };
  const asked = params.get('filter');
  const filter: PullFilter = FILTERS.some((f) => f.value === asked) ? (asked as PullFilter) : 'all';
  const asLens = params.get('lens');
  const lens: PullLens = LENSES.some((l) => l.value === asLens) ? (asLens as PullLens) : 'all';
  const me = pulls?.me ?? '';
  const arranged = arrange(pulls?.items ?? [], query, sort, filter);
  const shown = arranged.filter((p) => inLens(p, lens, me, watches));
  const sections = sectionsOf(shown, me);
  // the pull requests that can be picked to watch together: the agent is the viewer's and none is watched yet
  const order = sections.flatMap((s) => s.items.filter((p) => !!agent && !watches.has(pullKey(p))).map((p) => p.id));
  const picked = selected.filter((id) => order.includes(id));
  const picking = selecting || picked.length > 0;
  const { picking: barUp } = useShell();
  const bar = picked.length > 0;
  useEffect(() => {
    barUp(bar);
    return () => {
      barUp(false);
    };
  }, [bar, barUp]);
  const pick = (id: string, shift: boolean) => {
    setSelected(shift ? selectRange(order, picked, anchor, id) : toggleIn(picked, id));
    setAnchor(id);
  };
  const stopPicking = () => {
    setSelecting(false);
    setSelected([]);
    setAnchor(null);
  };
  const watchPicked = async () => {
    const prs = (pulls?.items ?? []).filter((p) => picked.includes(p.id)).map((p) => p.url);
    if (!prs.length || starting) return;
    setStarting(true);
    const ok = await act(`/api/agents/${agent}/watches/start`, { prs });
    setStarting(false);
    if (ok) stopPicking();
  };
  usePullKeys({ count: picked.length, watch: () => void watchPicked(), clear: stopPicking });
  if (!pulls)
    return (
      <Screen title="Pull requests" back={back}>
        <EmptyState icon={<Icon name="branch" />} title="No pull request reviews">
          {d.display} doesn&apos;t review pull requests.
        </EmptyState>
      </Screen>
    );
  const { github } = pulls;
  const open = pulls.items.find((p) => String(p.number) === params.get('pr') && p.id) ?? null;
  const actions = (
    <>
      {order.length > 0 && (
        <BarButton
          icon={picking ? 'check' : 'edit'}
          label={picking ? 'Done selecting' : 'Select'}
          onClick={
            picking
              ? stopPicking
              : () => {
                  setSelecting(true);
                }
          }
        />
      )}
      <BarButton icon="restart" label={refreshing ? 'Refreshing' : 'Refresh'} onClick={refresh} />
    </>
  );
  if (!github.ready && github.error === 'not set up')
    return (
      <Screen title="Pull requests" back={back}>
        <EmptyState icon={<Icon name="branch" />} title="Connect a GitHub App">
          Add its App ID and private key under Settings › Connection. Every repository the App is installed on shows up
          here.
        </EmptyState>
      </Screen>
    );
  const lenses = LENSES.map((l) => ({
    value: l.value,
    label: l.label,
    count: arranged.filter((p) => inLens(p, l.value, pulls.me, watches)).length,
  }));
  const filters = FILTERS.map((f) => ({
    ...f,
    count: arrange(pulls.items, query, sort, f.value).filter((p) => inLens(p, lens, pulls.me, watches)).length,
  }))
    .filter((f) => f.value === 'all' || f.value === filter || f.count > 0)
    .map((f) => ({ value: f.value, label: f.value === 'all' ? 'Any outcome' : `${f.label} · ${f.count}` }));
  const onOpen = (p: Pull) => {
    set('pr', String(p.number));
  };
  const where = github.accounts.length ? ` in ${github.accounts.join(', ')}` : '';
  return (
    <Screen
      title="Pull requests"
      back={back}
      actions={actions}
      status={
        <span>
          {github.error
            ? `GitHub didn't answer: ${github.error}`
            : `${plural(pulls.items.length, 'open pull request')}${where}${github.at ? ` · checked ${ago(github.at)}` : ''}`}
        </span>
      }
    >
      <Batch items={pulls.items} />
      <Stack gap="section">
        <SearchField
          aria-label="Search pull requests"
          placeholder="Search, or label:bug"
          data-pull-search=""
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key !== 'Escape') return;
            if (query) setQuery('');
            else e.currentTarget.blur();
          }}
        />
        {/* on a phone one row scrolls sideways (the sort its last chip); on a desktop the chips wrap */}
        <ChipRow label="Filter and sort" wrap={wide} bleed>
          <RowChipGroup
            aria-label="Show"
            options={lenses}
            value={[lens]}
            onValueChange={(v) => {
              set('lens', v[0] && v[0] !== 'all' ? v[0] : null);
            }}
          />
          <ChipMenu
            label="Outcome"
            value={filter}
            options={filters}
            onChange={(v) => {
              set('filter', v === 'all' ? null : v);
            }}
          />
          <ChipMenu label="Sort" icon="filter" value={sort} options={SORTS} onChange={setSort} />
        </ChipRow>
      </Stack>
      {sections.length ? (
        <>
          {picking && !picked.length && (
            <Footnote>Pick the pull requests to watch together: one Allow, one check chat for them all.</Footnote>
          )}
          {sections.map((s) => (
            <PullGroup
              key={s.key}
              title={sections.length > 1 ? s.title : undefined}
              items={s.items}
              watches={watches}
              name={name}
              agent={agent}
              wide={wide}
              now={now}
              picked={{ ids: picked, picking, onPick: pick }}
              onOpen={onOpen}
            />
          ))}
          {wide && (
            <Footnote>
              <Kbd>J</Kbd> <Kbd>K</Kbd> move · <Kbd>R</Kbd> review · <Kbd>W</Kbd> watch · <Kbd>X</Kbd> pick ·{' '}
              <Kbd>↵</Kbd> open · <Kbd>/</Kbd> search
            </Footnote>
          )}
        </>
      ) : (
        <EmptyState
          icon={<Icon name={lens === 'watching' ? 'eye' : 'branch'} />}
          title={
            !pulls.items.length
              ? refreshing
                ? 'Looking…'
                : 'No open pull requests'
              : lens !== 'all' && !query && filter === 'all'
                ? EMPTY[lens][0]
                : 'Nothing matches'
          }
        >
          {!pulls.items.length
            ? 'New pull requests in the repositories the App can see show up here.'
            : lens !== 'all' && !query && filter === 'all'
              ? EMPTY[lens][1]
              : 'Try other words or another filter.'}
        </EmptyState>
      )}
      <ReviewSheet
        p={open}
        companion={d}
        onClose={() => {
          set('pr', null);
        }}
      />
      <SelectionBar
        count={picked.length}
        label="Pull requests to watch"
        actions={[
          {
            label: `Watch ${plural(picked.length, 'pull request')} to production`,
            text: `Watch ${picked.length}`,
            icon: 'eye',
            keys: 'W',
            onPress: watchPicked,
          },
        ]}
        onClear={stopPicking}
      />
    </Screen>
  );
}
