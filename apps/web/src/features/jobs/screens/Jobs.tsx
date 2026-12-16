import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useJob, useJobs } from '@/shared/api/queries';
import { useOpenT3 } from '@/shared/api/t3';
import { isT3Link } from '@/shared/utils/t3';
import type { HeldUpdate } from '@agentlab/core/host';
import type { HubJob, JobQueue, JobSchedule, JobsPage } from '@agentlab/core/hub-system';
import type { JobAction } from '@agentlab/core/jobs';
import { kindLabel } from '@agentlab/core/jobs-rules';
import { shortName, shortVersion } from '@agentlab/core/text-rules';
import { plural } from '@/shared/utils/format';
import {
  ACTION_LOOK,
  actionsFor,
  clockAt,
  DONE_SHOWN,
  filtered,
  grouped,
  groupOf,
  GROUPS,
  jobKey,
  lastRun,
  parseJobKey,
  repeats,
  stateLabel,
  stateWords,
  timeline,
  when,
  type JobGroup,
} from '@/shared/utils/jobs';
import {
  useNow,
  BarButton,
  check,
  ChipMenu,
  CodeText,
  Console,
  GlyphTile,
  Inline,
  link,
  page,
  PageSheet,
  press,
  RowMenu,
  Screen,
  Wraps,
  type Question,
  Button,
  EmptyState,
  Group,
  Icon,
  KeyboardToolbar,
  Row,
  SkeletonRows,
  Status,
} from '@agentlab/ui';
import { useShell } from '@/shared/hooks/shell';
import { useAct } from '@/shared/hooks/act';

const back = { label: 'System', to: '/system' };

const TONE: Record<JobGroup, 'info' | 'warn' | 'bad' | 'ok' | undefined> = {
  running: 'info',
  waiting: undefined,
  delayed: 'warn',
  retrying: 'warn',
  failed: 'bad',
  done: 'ok',
};

// the kit's glyph for each action and group
const ACTION_ICON: Record<JobAction, string> = {
  cancel: 'close',
  pause: 'pause',
  resume: 'play',
  'run-now': 'play',
  retry: 'restart',
  dismiss: 'trash',
};
const GROUP_ICON: Record<JobGroup, string> = {
  running: 'play',
  waiting: 'clock',
  delayed: 'clock',
  retrying: 'restart',
  failed: 'alert',
  done: 'check',
};

const GROUP_FOOT: Partial<Record<JobGroup, string>> = {
  waiting: 'Next in line, or held until someone resumes them.',
  delayed: 'Each waits on something (the usage limit, a set time) and starts by itself.',
  retrying: 'A try failed; the next one comes by itself.',
  failed: 'Out of tries. Retry once what stopped it is fixed.',
  done: `The ${DONE_SHOWN} most recent.`,
};

/** What a cancel asks: what stops, and that it never runs again. */
function cancelAsk(jobs: HubJob[]): Question {
  const running = jobs.some((j) => j.state === 'active');
  const what = jobs.length === 1 ? `“${jobs[0]?.title ?? ''}”` : plural(jobs.length, 'job');
  return {
    title: `Cancel ${what}?`,
    text: `${running ? 'A running job is told to stop, with its chat or process. ' : ''}A cancelled job never runs again.`,
    confirm: jobs.length === 1 ? 'Cancel job' : `Cancel ${jobs.length}`,
    keep: 'Keep',
    danger: true,
  };
}

function useJobAct() {
  const act = useAct();
  return (j: HubJob, action: JobAction) =>
    act(
      '/api/jobs/act',
      { source: j.source, queue: j.queue, id: j.id, action },
      action === 'cancel' ? { confirm: cancelAsk([j]) } : {},
    );
}

// a link into the hub itself (a Docket card) stays in the app
function hubPath(href: string): string | null {
  if (href.startsWith('/')) return href;
  try {
    const url = new URL(href);
    return url.origin === window.location.origin ? `${url.pathname}${url.search}` : null;
  } catch {
    return null;
  }
}

/** What agentlab runs in the background, grouped by where each stands, with what runs by itself and its queues. */
export default function Jobs() {
  const read = useJobs();
  const [params, setParams] = useSearchParams();
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const { sheetUp } = useShell();
  useEffect(() => {
    sheetUp(picking);
    return () => {
      sheetUp(false);
    };
  }, [picking, sheetUp]);
  const d = read.data;
  const set = (k: string, v: string) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v);
    else next.delete(k);
    // a job's sheet takes its own history entry while it is up (shell/history), so back closes it
    setParams(next, { replace: true });
  };
  const stopPicking = () => {
    setPicking(false);
    setPicked(new Set());
  };
  const owned = !!d?.jobs.some((j) => j.owned && actionsFor(j).length > 0);
  if (!d)
    return (
      <Screen title="Jobs" back={back}>
        {read.isError ? (
          <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can’t read jobs">
            {read.error.message}
          </EmptyState>
        ) : (
          <SkeletonRows count={8} />
        )}
      </Screen>
    );
  const f = {
    where: params.get('where') ?? '',
    kind: params.get('kind') ?? '',
    group: (params.get('state') ?? '') as JobGroup | '',
  };
  const shown = filtered(d.jobs, f);
  const groups = grouped(shown);
  const failed = d.jobs.filter((j) => groupOf(j) === 'failed').length;
  const running = d.jobs.filter((j) => groupOf(j) === 'running').length;
  const toggle = (j: HubJob) => {
    const next = new Set(picked);
    if (next.has(jobKey(j))) next.delete(jobKey(j));
    else next.add(jobKey(j));
    setPicked(next);
  };
  return (
    <Screen
      title="Jobs"
      back={back}
      actions={
        owned ? (
          <BarButton
            icon={picking ? 'check' : 'edit'}
            label={picking ? 'Done selecting' : 'Select'}
            onClick={
              picking
                ? stopPicking
                : () => {
                    setPicking(true);
                  }
            }
          />
        ) : undefined
      }
      status={
        d.jobs.length > 0 && (
          <Status tone={failed ? 'bad' : running ? 'info' : 'ok'} live={running > 0}>
            {failed ? `${failed} failed` : running ? `${running} running` : 'Nothing running'}
          </Status>
        )
      }
    >
      {d.sources
        .filter((s) => !s.reachable)
        .map((s) => (
          <Group key={s.key}>
            <Row
              icon={<GlyphTile icon="alert" tone="warn" />}
              title={`${s.label} isn’t answering`}
              detail="Its jobs show once it’s back"
            />
          </Group>
        ))}
      {d.queues
        .filter((q) => q.paused)
        .map((q) => (
          <PausedQueue key={`${q.source}|${q.name}`} q={q} />
        ))}
      {d.jobs.length > 0 && <Filters d={d} f={f} set={set} />}
      {groups.map(([g, jobs]) => (
        <Group
          key={g}
          header={`${GROUPS.find((x) => x.key === g)?.title ?? g} · ${jobs.length}`}
          footer={GROUP_FOOT[g]}
        >
          {jobs.map((j) => (
            <JobRow
              key={jobKey(j)}
              j={j}
              picking={picking}
              picked={picked.has(jobKey(j))}
              onPick={() => {
                toggle(j);
              }}
              onOpen={() => {
                set('job', jobKey(j));
              }}
            />
          ))}
        </Group>
      ))}
      {!d.jobs.length && (
        <EmptyState icon={<Icon name="check" />} tone="ok" title="Nothing in the background">
          Reviews, Docket steps, chats waiting out the usage limit, updates and cleanups show here.
        </EmptyState>
      )}
      {d.jobs.length > 0 && !shown.length && (
        <EmptyState
          icon={<Icon name="filter" />}
          title="No jobs match"
          action={
            <Button
              variant="gray"
              onClick={() => {
                setParams(new URLSearchParams(), { replace: true });
              }}
            >
              Clear filters
            </Button>
          }
        >
          Nothing here fits these filters.
        </EmptyState>
      )}
      {!!d.held.length && (
        <Held
          list={d.held}
          open={params.get('held')}
          onOpen={(name) => {
            set('held', name);
          }}
        />
      )}
      {d.schedules.length > 0 && <Schedules list={d.schedules} />}
      {d.queues.length > 0 && <Queues list={d.queues} />}
      <Detail
        at={parseJobKey(params.get('job'))}
        onClose={() => {
          set('job', '');
        }}
      />
      {picking && (
        <Bulk
          jobs={d.jobs.filter((j) => picked.has(jobKey(j)))}
          onDone={stopPicking}
          onClear={() => {
            setPicked(new Set());
          }}
        />
      )}
    </Screen>
  );
}

function Filters({
  d,
  f,
  set,
}: {
  d: JobsPage;
  f: { where: string; kind: string; group: JobGroup | '' };
  set: (k: string, v: string) => void;
}) {
  const where = [...new Map(d.jobs.map((j) => [j.source, j.sourceLabel])).entries()];
  const kinds = [...new Set(d.jobs.map((j) => j.name))].toSorted();
  const groups = GROUPS.filter((g) => d.jobs.some((j) => groupOf(j) === g.key));
  return (
    <Inline gap="sm" wrap>
      {where.length > 1 && (
        <ChipMenu
          label="Where"
          icon="server"
          value={f.where}
          options={[{ value: '', label: 'Everywhere' }, ...where.map(([value, label]) => ({ value, label }))]}
          onChange={(v) => {
            set('where', v);
          }}
        />
      )}
      {kinds.length > 1 && (
        <ChipMenu
          label="Kind"
          icon="hash"
          value={f.kind}
          options={[{ value: '', label: 'Every kind' }, ...kinds.map((k) => ({ value: k, label: kindLabel(k) }))]}
          onChange={(v) => {
            set('kind', v);
          }}
        />
      )}
      <ChipMenu
        label="State"
        icon="filter"
        value={f.group}
        options={[{ value: '', label: 'Any state' }, ...groups.map((g) => ({ value: g.key, label: g.title }))]}
        onChange={(v) => {
          set('state', v);
        }}
      />
    </Inline>
  );
}

function JobRow({
  j,
  picking,
  picked,
  onPick,
  onOpen,
}: {
  j: HubJob;
  picking: boolean;
  picked: boolean;
  onPick: () => void;
  onOpen: () => void;
}) {
  const act = useJobAct();
  const now = useNow(30_000);
  const g = groupOf(j);
  const actions = actionsFor(j);
  const pickable = picking && actions.length > 0;
  const kind = kindLabel(j.name);
  const icon =
    j.state === 'paused' ? 'pause' : j.state === 'cancelling' || j.state === 'cancelled' ? 'close' : GROUP_ICON[g];
  return (
    <Row
      icon={
        pickable && picked ? (
          <GlyphTile icon="check" tone="accent" />
        ) : (
          <GlyphTile icon={icon} tone={j.state === 'cancelled' ? undefined : TONE[g]} />
        )
      }
      title={j.title}
      detail={[stateWords(j, now), timeline(j, now), j.sourceLabel, j.title !== kind && kind, !j.owned && 'status only']
        .filter(Boolean)
        .join(' · ')}
      accessory={
        !picking ? (
          <RowMenu
            label={`${j.title}: actions`}
            actions={[
              ...actions.map((a) => ({
                label: ACTION_LOOK[a].label,
                icon: ACTION_ICON[a],
                danger: a === 'cancel',
                onSelect: () => void act(j, a),
              })),
              { label: 'Details', icon: 'info', onSelect: onOpen },
            ]}
          />
        ) : undefined
      }
      render={pickable ? check(picked, onPick) : press(onOpen)}
    />
  );
}

function PausedQueue({ q }: { q: JobQueue }) {
  const act = useAct();
  const last = q.audit.at(-1);
  return (
    <Group
      footer={`Nothing new starts until it’s resumed${last ? ` (paused by ${last.by})` : ''}. What runs now goes on.`}
    >
      <Row
        icon={<GlyphTile icon="pause" tone="info" />}
        title={`${q.sourceLabel}: ${q.name} paused`}
        trailing={
          <Button
            variant="gray"
            size="sm"
            onClick={() => {
              void act('/api/jobs/queue', { source: q.source, queue: q.name, action: 'resume' });
            }}
          >
            Resume
          </Button>
        }
      />
    </Group>
  );
}

// "oxlint-tsgolint 7.0.2009" from npm:oxlint-tsgolint and its version (an image's tag only)
function heldName(h: HeldUpdate): string {
  return `${shortName(h.name)} ${shortVersion(h.version)}`;
}

function heldWhy(h: HeldUpdate, now: number): string {
  const error = (h.error ?? `It failed the ${h.check} check`).replace(/\.?$/, '.');
  if (h.rolledBack) return `${error} Rolled back after the update; the version before it runs.`;
  const next = h.retryAt ? `, ${when(h.retryAt, now)},` : '';
  return `${error} Tried again at the next dependency run${next} once agentlab is updated or a newer version is out.`;
}

/** Updates the dependency job held back: why, and the check's log a tap away. */
function Held({ list, open, onOpen }: { list: HeldUpdate[]; open: string | null; onOpen: (name: string) => void }) {
  const now = useNow(60_000);
  const shown = list.find((h) => h.name === open);
  const [kept, setKept] = useState(shown);
  if (shown && shown !== kept) setKept(shown);
  return (
    <>
      <Group header={`Held back · ${list.length}`} footer="Updates a check failed, so they weren’t taken.">
        {list.map((h) => (
          <Row
            key={h.name}
            icon={<GlyphTile icon={h.rolledBack ? 'alert' : 'restart'} tone={h.rolledBack ? 'warn' : undefined} />}
            title={heldName(h)}
            detail={h.error ?? `Failed the ${h.check} check`}
            chevron
            render={press(() => {
              onOpen(h.name);
            })}
          />
        ))}
      </Group>
      <PageSheet
        open={!!shown}
        onOpenChange={(o) => {
          if (!o) onOpen('');
        }}
        title={kept ? `${heldName(kept)} held back` : 'Held back'}
      >
        {kept && (
          <>
            <Group header="Why it wasn’t taken">
              <Row
                icon={<GlyphTile icon="alert" tone={kept.rolledBack ? 'warn' : 'info'} />}
                title={heldWhy(kept, now)}
                wrap
              />
            </Group>
            <Group>
              <Row title="Check" value={kept.check} />
              <Row title="Held since" value={clockAt(kept.at, now)} />
              {kept.retryAt && !kept.rolledBack && <Row title="Next run" value={clockAt(kept.retryAt, now)} />}
            </Group>
            {kept.log && <Console label="Log">{kept.log}</Console>}
          </>
        )}
      </PageSheet>
    </>
  );
}

const scheduleTitle = (s: JobSchedule) => s.title ?? kindLabel(s.name);

function Schedules({ list }: { list: JobSchedule[] }) {
  const act = useAct();
  const now = useNow(60_000);
  const post = (s: JobSchedule, action: string) =>
    void act('/api/jobs/schedule', { source: s.source, queue: s.queue, name: s.name, action });
  return (
    <Group header="Schedules" footer="What runs by itself. A run shows above only while it runs or once it failed.">
      {list.map((s) => (
        <Row
          key={`${s.source}|${s.queue}|${s.name}`}
          icon={
            <GlyphTile
              icon={s.paused ? 'pause' : s.last?.ok === false ? 'alert' : 'clock'}
              tone={s.paused ? 'warn' : s.last?.ok === false ? 'bad' : undefined}
            />
          }
          title={scheduleTitle(s)}
          detail={[
            repeats(s),
            s.paused ? 'paused' : s.next ? `next ${when(s.next, now)}` : '',
            lastRun(s.last, now),
            s.sourceLabel,
          ]
            .filter(Boolean)
            .join(' · ')}
          trailing={
            <RowMenu
              label={`${scheduleTitle(s)}: actions`}
              actions={[
                {
                  label: 'Run now',
                  icon: 'play',
                  onSelect: () => {
                    post(s, 'run-now');
                  },
                },
                s.paused
                  ? {
                      label: 'Resume',
                      icon: 'play',
                      onSelect: () => {
                        post(s, 'resume');
                      },
                    }
                  : {
                      label: 'Pause',
                      icon: 'pause',
                      onSelect: () => {
                        post(s, 'pause');
                      },
                    },
              ]}
            />
          }
        />
      ))}
    </Group>
  );
}

function Queues({ list }: { list: JobQueue[] }) {
  const act = useAct();
  const count = (q: JobQueue) => Object.entries(q.counts).filter(([, n]) => n > 0);
  return (
    <Group header="Queues" footer="Pause one to start nothing new in it.">
      {list.map((q) => (
        <Row
          key={`${q.source}|${q.name}`}
          icon={<GlyphTile icon={q.paused ? 'pause' : 'server'} tone={q.paused ? 'warn' : undefined} />}
          title={`${q.sourceLabel} · ${q.name}`}
          detail={
            count(q)
              .map(([s, n]) => `${n} ${s}`)
              .join(' · ') || 'Empty'
          }
          trailing={
            <Button
              variant="gray"
              size="sm"
              onClick={() => {
                void act(
                  '/api/jobs/queue',
                  { source: q.source, queue: q.name, action: q.paused ? 'resume' : 'pause' },
                  q.paused
                    ? {}
                    : {
                        confirm: {
                          title: `Pause ${q.sourceLabel}’s ${q.name} jobs?`,
                          text: 'Nothing new starts until you resume them; what runs now goes on.',
                          confirm: 'Pause',
                        },
                      },
                );
              }}
            >
              {q.paused ? 'Resume' : 'Pause'}
            </Button>
          }
        />
      ))}
    </Group>
  );
}

function Detail({ at, onClose }: { at: { source: string; queue: string; id: string } | null; onClose: () => void }) {
  const read = useJob(at);
  // the last one stays on the sheet while it closes
  const [kept, setKept] = useState(read.data);
  if (read.data && read.data !== kept) setKept(read.data);
  return (
    <PageSheet
      open={at !== null}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={kept?.job.title ?? 'Job'}
    >
      {kept ? (
        <DetailBody j={kept.job} log={kept.log} onClose={onClose} />
      ) : read.error ? (
        <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can’t load this job">
          {read.error.message}
        </EmptyState>
      ) : (
        <SkeletonRows count={5} />
      )}
    </PageSheet>
  );
}

function DetailBody({ j, log, onClose }: { j: HubJob; log: string[]; onClose: () => void }) {
  const act = useJobAct();
  const openT3 = useOpenT3();
  const now = useNow(30_000);
  const g = groupOf(j);
  const s = (ms: number) => clockAt(ms, now);
  const target = j.link ? hubPath(j.link.href) : null;
  const out = j.link?.href ?? '';
  const audit = j.audit ?? [];
  // a reason's first line, and the lines it lists under it (what failed, one a line)
  const [why = '', ...whyLines] = (j.failedReason ?? '').split('\n');
  return (
    <>
      {!j.owned && (
        <Group footer="Someone else’s job: what kind it is and where it stands, never what it’s about.">
          <Row icon={<GlyphTile icon="shield" tone="info" />} title="Status only" />
        </Group>
      )}
      {j.owned && g === 'failed' && j.failedReason && (
        <Group header="Why it failed">
          <Row
            icon={<GlyphTile icon="alert" tone="bad" />}
            title={why}
            detail={whyLines.length ? <CodeText text={whyLines.map((l) => l.trim()).join('\n')} /> : undefined}
            wrap
          />
        </Group>
      )}
      <Group>
        {/* a short value that fits a phone; what more there is to say wraps under it (why it failed has its own group) */}
        <Row
          title="State"
          value={stateLabel(j)}
          detail={
            g === 'failed' || stateWords(j, now) === stateLabel(j) ? undefined : <Wraps>{stateWords(j, now)}</Wraps>
          }
          wrap
        />
        {j.link && (
          <Row
            title="For"
            value={j.link.label}
            chevron
            render={isT3Link(out) ? press(openT3(out)) : target ? page(target) : link(out)}
          />
        )}
        <Row title="Where" value={j.sourceLabel} />
        <Row title="Kind" value={kindLabel(j.name)} />
        <Row title="Tries" value={`${j.attempt} of ${j.attempts}`} />
        <Row title="Queued" value={s(j.createdAt)} />
        {j.nextTryAt && (g === 'delayed' || g === 'retrying') && (
          <Row title={g === 'delayed' ? 'Starts' : 'Next try'} value={s(j.nextTryAt)} />
        )}
        {j.startedAt && <Row title="Started" value={s(j.startedAt)} />}
        {j.finishedAt && <Row title="Ended" value={s(j.finishedAt)} />}
      </Group>
      {actionsFor(j).length > 0 && (
        <Group>
          {actionsFor(j).map((a) => (
            <Row
              key={a}
              icon={<GlyphTile icon={ACTION_ICON[a]} tone={a === 'cancel' ? 'bad' : undefined} />}
              title={ACTION_LOOK[a].label}
              variant="action"
              render={press(() => {
                void act(j, a).then((ok) => {
                  if (ok && (a === 'dismiss' || a === 'cancel')) onClose();
                });
              })}
            />
          ))}
        </Group>
      )}
      {audit.length > 0 && (
        <Group header="What was done">
          {[...audit].toReversed().map((e) => (
            <Row
              key={`${e.at}-${e.what}`}
              title={e.why ? `${e.what}: ${e.why}` : e.what}
              detail={e.by === 'agentlab' ? 'agentlab itself' : e.by}
              value={clockAt(e.at, now)}
            />
          ))}
        </Group>
      )}
      {log.some((l) => l.trim()) && <Console label="Log">{log.join('\n')}</Console>}
    </>
  );
}

const BULK: JobAction[] = ['cancel', 'pause', 'resume', 'run-now', 'retry'];

/** The picked jobs' actions, on a bar along the foot: only what applies to one of them at least. */
function Bulk({ jobs, onDone, onClear }: { jobs: HubJob[]; onDone: () => void; onClear: () => void }) {
  const act = useAct();
  const can = BULK.filter((a) => jobs.some((j) => actionsFor(j).includes(a)));
  const run = async (action: JobAction) => {
    const body = { action, jobs: jobs.map((j) => ({ source: j.source, queue: j.queue, id: j.id })) };
    if (await act('/api/jobs/bulk', body, action === 'cancel' ? { confirm: cancelAsk(jobs) } : {})) onDone();
  };
  return (
    <KeyboardToolbar aria-label={`${plural(jobs.length, 'job')} selected`} always>
      {jobs.length === 0 ? (
        <Button variant="plain" size="sm" disabled>
          Select jobs
        </Button>
      ) : (
        <>
          {can.map((a) => (
            <Button
              key={a}
              variant="plain"
              size="sm"
              onClick={() => {
                void run(a);
              }}
            >
              {ACTION_LOOK[a].label}
            </Button>
          ))}
          <Button variant="plain" size="sm" onClick={onClear}>
            Clear
          </Button>
        </>
      )}
    </KeyboardToolbar>
  );
}
