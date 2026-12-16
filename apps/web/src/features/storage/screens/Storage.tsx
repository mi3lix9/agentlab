import { useState } from 'react';
import { useStorage } from '@/shared/api/queries';
import type { Convert, Pool } from '@agentlab/core/hub-parts';
import { person } from '@agentlab/core/person-rules';
import type { DiskImage, DiskScan, PersonDisk, Storage as Data } from '@agentlab/core/hub-system';
import { CONVERTING, convertLine, fsLine } from '@/shared/utils/convert';
import { ago, dateLabel, gb, pct, plural, toneFor } from '@/shared/utils/format';
import {
  Button,
  EmptyState,
  Group,
  Icon,
  Row,
  SkeletonRows,
  Status,
  BarButton,
  FormSheet,
  GlyphTile,
  page,
  press,
  RowMenu,
  Screen,
  TextField,
  UsageBars,
} from '@agentlab/ui';
import { useAct } from '@/shared/hooks/act';
import { EventGroup } from '@/shared/components/events';

const back = { label: 'System', to: '/system' };
const ALERT_AT = 80; // the Needs you alert's line

const mounted = (p: PersonDisk): p is PersonDisk & Pool => !!p.size;

const usedTone = (p: number) => (toneFor(p) === 'ok' ? undefined : toneFor(p));

/** How full the disks are, what holds the space, and cleaning up. */
export default function Storage() {
  const read = useStorage();
  const act = useAct();
  const d = read.data;
  const rescan = d?.manage ? (
    <BarButton
      icon="restart"
      label="Rescan"
      onClick={() => {
        void act('/api/storage/rescan');
      }}
    />
  ) : undefined;
  if (!d)
    return (
      <Screen title="Storage" back={back}>
        {read.isError ? (
          <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can’t read storage">
            {read.error.message}
          </EmptyState>
        ) : (
          <SkeletonRows count={6} />
        )}
      </Screen>
    );
  const shared = d.mode === 'shared';
  const disks = d.people.filter(mounted);
  const total: Pool | null =
    d.pool ??
    (disks.length
      ? disks.reduce((a, p) => ({ size: a.size + p.size, used: a.used + p.used, avail: a.avail + p.avail }), {
          size: 0,
          used: 0,
          avail: 0,
        })
      : null);
  const used = total ? pct(total.used, total.size) : 0;
  const poolFs = d.pool
    ? fsLine(
        d.pool,
        d.converts?.find((c) => c.disk === 'pool'),
      )
    : undefined;
  // once measured, the budget is the one number: the disks below are what it is made of
  const b = d.manage ? d.budget : undefined;
  const status = b ? (
    <Status tone={BUDGET_TONE[b.level]}>{`${gb(b.used, 0)} of ${gb(b.budget, 0)} used · ${b.pct.toFixed(0)}%`}</Status>
  ) : (
    total && !d.manage && <Status tone={toneFor(used)}>{`${used.toFixed(0)}% used · ${gb(total.avail)} free`}</Status>
  );
  return (
    <Screen title="Storage" back={back} actions={rescan} status={status}>
      {!d.reported ? (
        <EmptyState icon={<Icon name="clock" />} title="No numbers yet">
          The host watcher reports every 30 seconds.
        </EmptyState>
      ) : (
        <>
          {d.manage && <DiskBudget budget={d.budget} fs={poolFs ?? undefined} />}
          {total && !d.manage && (
            <Group
              header={d.pool ? 'Agents pool' : disks.length === 1 ? 'Disk' : `${disks.length} disks together`}
              footer={`Above ${ALERT_AT}% it shows under Needs you.`}
            >
              <Row
                icon={<GlyphTile icon="disk" tone={usedTone(used)} />}
                title={`${gb(total.avail)} free`}
                detail={`${gb(total.used)} used of ${gb(total.size, 0)}`}
                value={`${used.toFixed(0)}%`}
              />
              {poolFs && <Row icon={<GlyphTile icon="server" />} title="Filesystem" value={poolFs} />}
            </Group>
          )}
          {!!d.converts?.length && (
            <Group
              header="Converting to btrfs"
              footer="Copied while the agents work; each disk switches in seconds once its agents are idle."
            >
              {d.converts.map((c) => (
                <Conversion
                  key={c.disk}
                  c={c}
                  retry={d.manage}
                  name={
                    c.disk === 'pool'
                      ? 'Agents pool'
                      : (d.people.find((p) => person(p.email) === c.disk)?.email ?? c.disk)
                  }
                />
              ))}
            </Group>
          )}
          {!shared && d.people.length > 0 && (
            <Group header="Disks" footer="One per person, shared by their agents.">
              {d.people.map((p) => (
                <PersonRow key={p.email} p={p} convert={d.converts?.find((c) => c.disk === person(p.email))} />
              ))}
            </Group>
          )}
          {d.manage && <UnusedDisks images={d.images ?? []} />}
          <Breakdown scan={d.scan} />
        </>
      )}
      {d.manage && <Reclaim d={d} />}
      {d.manage && (
        <EventGroup header="Cleanups and alerts" footer="Twice a day, plus any started here." events={d.events} />
      )}
    </Screen>
  );
}

type Budget = NonNullable<Data['budget']>;
const BUDGET_TONE = { ok: 'ok', warn: 'warn', block: 'bad' } as const;
const BUDGET_LINE = {
  ok: (b: Budget) => `${gb(b.budget - b.used, 0)} left`,
  warn: () => 'Nearly full',
  block: () => 'Full: new work paused',
};
const BUDGET_FOOT = {
  ok: 'Warns at 80%; at 95% new builds and heavy jobs pause.',
  warn: 'At 95% new builds and heavy jobs pause until space is freed.',
  block: 'New builds and heavy jobs are paused until space is freed.',
};

// How each part outside the pool is kept small, since it has no share of it.
const KEPT_BY: Partial<Record<Budget['parts'][number]['key'], string>> = {
  images: 'Current and previous only',
  logs: 'Rotated',
};

/** agentlab's one disk budget, the agents' pool: how much of it is used, each part against its share, what is
 *  outside it, and on WSL the disk they all live on. */
function DiskBudget({ budget: b, fs }: { budget: Budget | undefined; fs?: string }) {
  if (!b)
    return (
      <Group header="Disk budget">
        <Row icon={<GlyphTile icon="clock" />} title="Measuring…" detail="Every few minutes" />
      </Group>
    );
  const tone = BUDGET_TONE[b.pool];
  return (
    <>
      <Group header="Disk budget" footer={`${BUDGET_FOOT[b.pool]} Measured ${ago(b.at)}.`}>
        <Row
          icon={<GlyphTile icon={b.pool === 'ok' ? 'disk' : 'alert'} tone={tone === 'ok' ? undefined : tone} />}
          title={`${gb(b.used, 0)} of ${gb(b.budget, 0)} used`}
          detail={BUDGET_LINE[b.pool](b)}
          last
        />
        <UsageBars windows={[{ label: 'Budget', used: b.pct, resets: '', tone }]} />
      </Group>
      {b.wsl && <WslDisk disk={b.wsl} />}
      <BudgetParts header="In the pool" parts={b.parts.filter((p) => p.inPool)} fs={fs} />
      <BudgetParts
        footer="In Docker's store, shared with the host's other stacks; not part of the pool's %."
        parts={b.parts.filter((p) => !p.inPool)}
      />
    </>
  );
}

type Wsl = NonNullable<Budget['wsl']>;
const WSL_FOOT = {
  ok: "The pool, Docker's images and Ubuntu share it. Warns at 80% or under 8 GB free; at 95% or under 4 GB new builds and heavy jobs pause.",
  warn: 'At 95% or under 4 GB free new builds and heavy jobs pause until space is freed.',
  block: 'New builds and heavy jobs are paused until space is freed.',
};

/** The WSL distro's disk: the pool's image, Docker's store and the OS fill it, so it can fill before the pool does. */
function WslDisk({ disk: d }: { disk: Wsl }) {
  const tone = BUDGET_TONE[d.level];
  return (
    <Group header="WSL disk" footer={WSL_FOOT[d.level]}>
      <Row
        icon={<GlyphTile icon={d.level === 'ok' ? 'disk' : 'alert'} tone={tone === 'ok' ? undefined : tone} />}
        title={`${gb(d.free)} free`}
        detail={`${gb(d.used, 0)} used of ${gb(d.size, 0)}`}
        value={d.level === 'ok' ? `${d.pct.toFixed(0)}%` : undefined}
        trailing={d.level === 'ok' ? undefined : <Status tone={tone}>{`${d.pct.toFixed(0)}%`}</Status>}
      />
    </Group>
  );
}

function BudgetParts({
  header,
  footer,
  parts,
  fs,
}: {
  header?: string;
  footer?: string;
  parts: Budget['parts'];
  fs?: string;
}) {
  if (!parts.length) return null;
  return (
    <Group header={header} footer={footer}>
      {fs && <Row icon={<GlyphTile icon="server" />} title="Filesystem" value={fs} />}
      {parts
        .toSorted((x, y) => y.bytes - x.bytes)
        .map((p) => {
          const over = p.cap > 0 && p.bytes > p.cap;
          const detail = p.inPool ? `${over ? 'Over its share of' : 'Share'} ${gb(p.cap, 0)}` : KEPT_BY[p.key];
          return (
            <Row
              key={p.key}
              title={p.label}
              wrap
              detail={detail}
              value={over ? undefined : gb(p.bytes)}
              trailing={over ? <Status tone="warn">{gb(p.bytes)}</Status> : undefined}
            />
          );
        })}
    </Group>
  );
}

export function Conversion({ c, retry, name }: { c: Convert; retry: boolean; name: string }) {
  const act = useAct();
  const { text, value, stuck } = convertLine(c);
  return (
    <Row
      icon={<GlyphTile icon={stuck ? 'alert' : 'disk'} tone={stuck ? 'warn' : 'info'} />}
      title={name}
      detail={`${CONVERTING} · ${text}`}
      value={!stuck && value !== null && value !== undefined ? `${Math.round(value)}%` : undefined}
      trailing={
        stuck && retry && c.state !== 'blocked' ? (
          <Button
            variant="gray"
            size="sm"
            onClick={() => {
              void act(`/api/storage/convert/${c.disk}/retry`);
            }}
          >
            Retry
          </Button>
        ) : undefined
      }
    />
  );
}

function PersonRow({ p, convert }: { p: PersonDisk; convert?: Convert }) {
  if (!mounted(p))
    return (
      <Row
        icon={<GlyphTile icon="alert" tone="warn" />}
        title={p.email}
        detail="Not mounted: their agents can’t start"
        value={p.agents.join(', ')}
      />
    );
  const used = pct(p.used, p.size);
  const fs = fsLine(p, convert);
  return (
    <Row
      icon={<GlyphTile icon="disk" tone={usedTone(used)} />}
      title={p.email}
      detail={[p.agents.join(', '), `${used.toFixed(0)}% of ${gb(p.size, 0)}`, fs].filter(Boolean).join(' · ')}
      value={`${gb(p.avail)} free`}
    />
  );
}

/** Disk images no agent uses (left by a removed agent): a look inside, then Archive or Delete once its name is typed. */
function UnusedDisks({ images }: { images: DiskImage[] }) {
  const act = useAct();
  const [asking, setAsking] = useState<{ i: DiskImage; what: 'delete' | 'archive' } | null>(null);
  const [typed, setTyped] = useState('');
  const unused = images.filter((i) => !i.used);
  if (!unused.length) return null;
  const verb = asking?.what === 'archive' ? 'Archive' : 'Delete';
  return (
    <>
      <Group header="Not used by any agent" footer="Left by a removed agent. agentlab never deletes a disk by itself.">
        {unused.map((i) => (
          <Row
            key={i.person}
            icon={<GlyphTile icon="disk" />}
            title={i.person}
            detail={`${gb(i.real)} of ${gb(i.size, 0)} · changed ${dateLabel(i.changed)}`}
            trailing={
              <RowMenu
                label={`${i.person}: actions`}
                actions={[
                  {
                    label: 'Look inside',
                    icon: 'search',
                    onSelect: () => {
                      void act(`/api/storage/disk/${i.person}/peek`);
                    },
                  },
                  {
                    label: 'Archive…',
                    icon: 'archive',
                    onSelect: () => {
                      setTyped('');
                      setAsking({ i, what: 'archive' });
                    },
                  },
                  {
                    label: 'Delete…',
                    icon: 'trash',
                    danger: true,
                    onSelect: () => {
                      setTyped('');
                      setAsking({ i, what: 'delete' });
                    },
                  },
                ]}
              />
            }
          />
        ))}
      </Group>
      {unused
        .filter((i) => i.peek)
        .map((i) => (
          <Group
            key={`${i.person} inside`}
            header={`Inside ${i.person}`}
            footer={`Looked ${ago(i.peek?.at)} · ${i.peek?.fs ?? ''}`}
          >
            {(i.peek?.folders ?? []).slice(0, 8).map((f) => (
              <Row key={f.path} title={f.path} value={gb(f.bytes)} />
            ))}
          </Group>
        ))}
      <FormSheet
        open={asking !== null}
        onOpenChange={(open) => {
          if (!open) setAsking(null);
        }}
        title={`${verb} disk`}
        submit={verb}
        canSubmit={!!asking && typed.trim() === asking.i.person}
        onSubmit={() => {
          if (!asking) return;
          void act(`/api/storage/disk/${asking.i.person}/${asking.what}`).then((ok) => {
            if (ok) setAsking(null);
          });
        }}
      >
        <Group
          footer={
            asking?.what === 'archive'
              ? `It moves to the archive folder on this machine. Type ${asking.i.person} to go on.`
              : `Every file on it goes, for good. Type ${asking?.i.person ?? ''} to go on.`
          }
        >
          <Row
            title="Name"
            trailing={
              <TextField
                aria-label="Disk name"
                value={typed}
                placeholder={asking?.i.person}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) => {
                  setTyped(e.target.value);
                }}
              />
            }
          />
        </Group>
      </FormSheet>
    </>
  );
}

const NOISE = 100 * 2 ** 20; // differences under 100 MB are not worth a line

/** What holds the space, per agent: its biggest folders, as stored (after compression, shared data once). */
function Breakdown({ scan }: { scan: DiskScan | undefined }) {
  if (!scan)
    return (
      <Group header="Where the space goes">
        <Row icon={<GlyphTile icon="clock" />} title="Measuring…" detail="A full scan takes about a minute" />
      </Group>
    );
  const r = scan.reconcile;
  const footer = `Measured ${ago(scan.at)}, every 3 hours.`;
  return (
    <>
      {r && (
        <Group header="How it adds up" footer={footer}>
          <Row title="Agents’ folders" value={gb(r.folders)} />
          {r.overhead >= NOISE && <Row title="The disk’s own bookkeeping" value={gb(r.overhead)} />}
          {Math.abs(r.since) >= NOISE && (
            <Row
              title={r.since >= 0 ? 'Written since' : 'Freed since'}
              value={`${r.since >= 0 ? '+' : '−'}${gb(Math.abs(r.since))}`}
            />
          )}
          <Row title="Used now" value={gb(r.now)} />
        </Group>
      )}
      {scan.profiles.map((x) => (
        <Group key={x.name} header={`${x.name} · ${gb(x.total)}`} footer={r ? undefined : footer}>
          {x.biggest.length ? (
            x.biggest.map((i) => <Row key={i.path} title={i.path} detail={i.hint || undefined} value={gb(i.bytes)} />)
          ) : (
            <Row title="Nothing big" detail={plural(x.top.length, 'folder')} />
          )}
        </Group>
      ))}
    </>
  );
}

function Reclaim({ d }: { d: Data }) {
  const act = useAct();
  const last = d.events.filter((e) => e.kind === 'cleanup').toSorted((a, b) => b.at - a.at)[0];
  return (
    <Group
      header="Reclaim space"
      footer={`Docker leftovers, package caches, idle worktrees and stale scratch builds in every agent. Runs twice a day${last ? `; last ${ago(last.at)}${last.detail ? `, ${last.detail}` : ''}` : ''}.`}
    >
      <Row
        icon={<GlyphTile icon="archive" />}
        title="Clean up now"
        variant="action"
        render={press(() => {
          void act(
            '/api/storage/cleanup',
            {},
            {
              confirm: {
                title: 'Clean up every agent now?',
                text: 'Docker leftovers unused for a day, package caches, idle worktrees and stale scratch builds go.',
                confirm: 'Clean up',
                danger: true,
              },
            },
          );
        })}
      />
      <Row icon={<GlyphTile icon="clock" />} title="What it cleaned" chevron render={page('/cleanup')} />
    </Group>
  );
}
