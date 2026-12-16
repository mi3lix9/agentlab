import { useState } from 'react';
import { useCleanup } from '@/shared/api/queries';
import type { CleanupKind } from '@agentlab/core/host';
import type { CleanupItem, CleanupShown as CleanupRun } from '@agentlab/core/hub-system';
import { ago, clock, duration, gb, plural } from '@/shared/utils/format';
import {
  useNow,
  GlyphTile,
  page,
  PageSheet,
  press,
  Screen,
  EmptyState,
  Group,
  Icon,
  Row,
  SkeletonRows,
  Spinner,
  Status,
} from '@agentlab/ui';
import { useAct } from '@/shared/hooks/act';

const back = { label: 'Storage', to: '/storage' };

const ICON: Record<CleanupKind, string> = {
  container: 'server',
  network: 'link',
  volume: 'disk',
  process: 'bolt',
  zombie: 'bolt',
  worktree: 'branch',
  docker: 'server',
  files: 'folder',
  temp: 'clock',
};

const TONE: Record<CleanupItem['outcome'], 'ok' | 'bad' | undefined> = {
  cleaned: 'ok',
  skipped: undefined,
  failed: 'bad',
};

function ItemRow({ i }: { i: CleanupItem }) {
  return (
    <Row
      icon={<GlyphTile icon={ICON[i.kind]} tone={TONE[i.outcome]} />}
      title={i.name}
      detail={[i.why, i.agent || 'Server'].join(' · ')}
      value={i.bytes > 0 ? gb(i.bytes) : undefined}
    />
  );
}

const runLine = (r: CleanupRun) =>
  `${gb(r.freed)} · ${r.cleaned} cleaned · ${r.skipped} left${r.failed ? ` · ${r.failed} failed` : ''}`;

/** What the janitor cleaned (only what agentlab made and nothing uses), what it left and why, and a preview. */
export default function Cleanup() {
  const read = useCleanup();
  const act = useAct();
  const now = useNow(1000);
  const [open, setOpen] = useState<{ title: string; items: CleanupItem[] } | null>(null);
  const [shown, setShown] = useState(false);
  const d = read.data;
  if (!d)
    return (
      <Screen title="Cleanup" back={back}>
        {read.isError ? (
          <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can’t read cleanups">
            {read.error.message}
          </EmptyState>
        ) : (
          <SkeletonRows count={6} />
        )}
      </Screen>
    );
  const [last, ...older] = d.runs;
  const running = d.running;
  const busy = running !== null;
  const words = !running
    ? null
    : running.state === 'queued'
      ? 'Waiting its turn…'
      : running.step || (running.preview ? 'Looking for what it would clean…' : 'Cleaning up…');
  const sheet = (title: string, items: CleanupItem[]) => {
    setOpen({ title, items });
    setShown(true);
  };
  const runGroups = (title: string, run: CleanupRun) => {
    const done = run.items.filter((i) => i.outcome !== 'skipped');
    const left = run.items.filter((i) => i.outcome === 'skipped');
    return (
      <Group
        key={title}
        header={title}
        footer={
          run.dry
            ? `${ago(run.at)}: what a cleanup would do now. Nothing was touched.`
            : `${ago(run.at)}, ${run.why === 'scheduled' ? 'on schedule' : run.why}.`
        }
      >
        {done.length ? (
          done.map((i, n) => <ItemRow key={n} i={i} />)
        ) : (
          <Row
            icon={<GlyphTile icon="check" tone="ok" />}
            title={run.dry ? 'Nothing to clean' : 'Nothing needed cleaning'}
            detail="Everything agentlab made is in use"
          />
        )}
        {left.length > 0 && (
          <Row
            title="Left alone, and why"
            value={left.length}
            chevron
            render={press(() => {
              sheet('Left alone', left);
            })}
          />
        )}
      </Group>
    );
  };
  return (
    <Screen
      title="Cleanup"
      back={back}
      status={
        busy ? (
          <Status tone="info" live>
            {`${words ?? ''} ${duration(now - running.since)}`}
          </Status>
        ) : last ? (
          <Status tone={last.failed ? 'bad' : 'ok'}>{`${gb(last.freed)} reclaimed ${ago(last.at)}`}</Status>
        ) : undefined
      }
    >
      {!d.reported && (
        <Group>
          <Row
            icon={<GlyphTile icon="alert" tone="warn" />}
            title="This machine isn’t answering"
            detail="The janitor’s record shows once it’s back"
          />
        </Group>
      )}
      {d.failed && (
        <Group>
          <Row
            icon={<GlyphTile icon="alert" tone="bad" />}
            title="The last cleanup failed"
            detail={d.failed.reason || 'It ran out of tries'}
            wrap
          />
        </Group>
      )}
      <Group
        footer={
          d.next && !busy
            ? `Next ${clock(d.next)}. Twice a day, and at once when an agent’s disk passes 90%.`
            : 'Only what agentlab made and nothing uses goes; live chats and running agents are never touched.'
        }
      >
        <Row
          icon={<GlyphTile icon="archive" />}
          title="Clean up now"
          variant="action"
          disabled={busy || !d.reported}
          trailing={busy ? <Spinner /> : undefined}
          render={press(() => {
            void act(
              '/api/cleanup/run',
              {},
              {
                confirm: {
                  title: 'Clean up now?',
                  text: 'Only what agentlab made and nothing uses goes; live chats and running agents are never touched.',
                  confirm: 'Clean up',
                },
              },
            );
          })}
        />
        <Row
          icon={<GlyphTile icon="search" />}
          title="Preview"
          detail="What it would clean, touching nothing"
          variant="action"
          disabled={busy || !d.reported}
          render={press(() => {
            void act('/api/cleanup/preview');
          })}
        />
        <Row icon={<GlyphTile icon="bolt" />} title="Its jobs" chevron render={page('/jobs?where=host&kind=janitor')} />
      </Group>
      {d.runs.length > 0 && (
        <Group header="All kept runs">
          <Row title="Reclaimed" value={gb(d.runs.reduce((n, r) => n + r.freed, 0))} />
          <Row title="Cleaned" value={d.runs.reduce((n, r) => n + r.cleaned, 0)} />
          <Row title="Failed" value={d.runs.reduce((n, r) => n + r.failed, 0)} />
        </Group>
      )}
      {d.preview && runGroups('Preview', d.preview)}
      {last && runGroups('Last run', last)}
      {!last && !d.preview && (
        <EmptyState icon={<Icon name="archive" />} title="No cleanups yet">
          What each run cleans, and what it leaves and why, shows here.
        </EmptyState>
      )}
      {older.length > 0 && (
        <Group header="Earlier" footer="The janitor keeps its last 30 runs.">
          {older.map((r) => (
            <Row
              key={r.at}
              icon={
                <GlyphTile icon={r.failed ? 'alert' : 'check'} tone={r.failed ? 'bad' : r.cleaned ? 'ok' : undefined} />
              }
              title={ago(r.at)}
              detail={runLine(r)}
              chevron={r.items.length > 0}
              render={
                r.items.length > 0
                  ? press(() => {
                      sheet(`Run ${ago(r.at)}`, r.items);
                    })
                  : undefined
              }
            />
          ))}
        </Group>
      )}
      <PageSheet open={shown} onOpenChange={setShown} title={open?.title ?? ''}>
        <Group header={plural(open?.items.length ?? 0, 'thing')}>
          {(open?.items ?? []).map((i, n) => (
            <ItemRow key={n} i={i} />
          ))}
        </Group>
      </PageSheet>
    </Screen>
  );
}
