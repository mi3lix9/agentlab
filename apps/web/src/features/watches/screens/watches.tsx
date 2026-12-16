import { useState } from 'react';
import { usePost } from '@/shared/api/actions';
import { openOutside } from '@/shared/api/embed';
import { useWatches } from '@/shared/api/queries';
import { useOpenT3 } from '@/shared/api/t3';
import type { AgentWatch as Watch, WatchesPage } from '@agentlab/core/hub-agents';
import type { ClaimView as WatchClaim, HitView as WatchHit } from '@agentlab/core/watch';
import { useFeedback } from '@/shared/hooks/feedback';
import { capitalize, exact, ago, plural, timeOfDay } from '@/shared/utils/format';
import {
  activityOf,
  badLinesLine,
  canExtend,
  checksLine,
  claimChip,
  claimLine,
  defaultHours,
  FIX_STATE,
  groupLine,
  headLine,
  limitLine,
  hourChoices,
  isOpenIssue,
  issueChip,
  modelName,
  NBSP,
  NEED,
  readPulls,
  sharedSheet,
  stagesOf,
  summaryOf,
  toolsLine,
  trafficLine,
  watchLine,
  watchOver,
  watchPill,
  type Entry,
} from '@/shared/utils/watch';
import {
  EmptyState,
  Group,
  Icon,
  Row,
  SkeletonRows,
  Status,
  AreaField,
  BodyField,
  FieldNote,
  GroupHeader,
  SegmentedControl,
  SegmentedControlItem,
  CodeText,
  FormSheet,
  GlyphTile,
  link,
  page,
  PageSheet,
  press,
  RowMenu,
  sayError,
  Stack,
  Text,
  Wraps,
} from '@agentlab/ui';
import { StageTrack } from '@/features/watches/components/StageTrack';
import { useAct } from '@/shared/hooks/act';

// The agent's PR watches, its owner's: a card per running watch, titled by its PR (its way to production as a track,
// one line on how it is going and what needs the owner, each claim and each new issue as a row with its status, then
// the watch's activity, newest first). The full text of any row (a check's reasoning and method, evidence, the fix)
// is behind a tap. Everything shown is the watch's machines and jobs as the agent serves them.

const undoBy = () => Date.now() + 6000; // the agent holds a merge this long

const ACTIVITY_SHOWN = 6;

type Answering = { watch: Watch; why: 'how' | 'change' } | null;

export function Watches({ agent }: { agent: string }) {
  const read = useWatches(agent);
  const [adding, setAdding] = useState(false);
  const [answering, setAnswering] = useState<Answering>(null);
  const watches = read.data?.watches;
  const add = (
    <Group footer="Or tag your companion: watch and the PR’s link.">
      <Row
        icon={<GlyphTile icon="plus" />}
        title="Watch a PR…"
        variant="action"
        render={press(() => {
          setAdding(true);
        })}
      />
    </Group>
  );
  const sheets = (
    <>
      <StartSheet agent={agent} repoHours={read.data?.repoHours ?? {}} open={adding} onOpenChange={setAdding} />
      <AnswerSheet
        agent={agent}
        answering={answering}
        onClose={() => {
          setAnswering(null);
        }}
      />
    </>
  );
  if (!watches)
    return read.isError ? (
      <EmptyState icon={<Icon name="alert" />} tone="warn" title="Can’t read its watches">
        {read.error.message}
      </EmptyState>
    ) : (
      <SkeletonRows count={5} />
    );
  const live = watches.filter((w) => !watchOver(w));
  const over = watches.filter(watchOver);
  if (!watches.length)
    return (
      <>
        <EmptyState icon={<Icon name="eye" />} title="No PR watches yet">
          A watched PR is followed to production, then checked there: did it do what it said, and did it break anything
          new.
        </EmptyState>
        {add}
        {sheets}
      </>
    );
  // each batch started together whose one Allow is still to give, once (its sheet is the same on every member)
  const batches = [...new Set(live.flatMap((w) => (sharedSheet(w) ? [w.batch?.id ?? ''] : [])))];
  return (
    <>
      {add}
      {batches.map((id) => (
        <BatchPlan key={id} agent={agent} members={live.filter((w) => w.batch?.id === id)} />
      ))}
      {live.length > 1 && read.data && <GroupCard agent={agent} live={live} group={read.data.group} />}
      {live.map((w) => (
        <WatchCard
          key={w.id}
          agent={agent}
          w={w}
          together={live.length > 1}
          onAnswer={(why) => {
            setAnswering({ watch: w, why });
          }}
        />
      ))}
      {over.length > 0 && (
        <Group header="Finished">
          {over.map((w) => {
            const pill = watchPill(w);
            return (
              <Row
                key={w.id}
                icon={<GlyphTile icon={pill.icon} tone={pill.tone === 'idle' ? undefined : pill.tone} />}
                title={`#${w.number} ${w.title}`}
                wrap
                detail={
                  <Wraps>
                    <Status tone={pill.tone}>{pill.label}</Status>
                    {` · ${w.repo} · ${watchLine(w)}`}
                  </Wraps>
                }
                chevron
                render={link(w.url)}
              />
            );
          })}
        </Group>
      )}
      {sheets}
    </>
  );
}

type Run = (
  body: Record<string, unknown>,
  how?: { confirm?: { title: string; text?: string; confirm: string; danger?: boolean } },
) => Promise<boolean>;

// What a tap opened: a claim, an issue, one line of the activity (by its key), or the checks' settings.
type Detail = { kind: 'claim' | 'issue' | 'entry'; id: string } | { kind: 'checks' };

// The PRs watched at once, as one card: each with its own state, and the one chat their checks run in. Stopping one
// leaves the rest going; its full card is below.
function GroupCard({ agent, live, group }: { agent: string; live: Watch[]; group: WatchesPage['group'] }) {
  const openT3 = useOpenT3();
  const act = useAct();
  return (
    <Group
      header={`Watching together · ${live.length}`}
      footer="Their checks run in one chat, a turn for every PR that is due. Stopping one leaves the rest going."
    >
      {live.map((w) => {
        const pill = watchPill(w);
        const head = headLine(w);
        return (
          <Row
            key={w.id}
            icon={<GlyphTile icon={pill.icon} tone={pill.tone === 'idle' ? undefined : pill.tone} />}
            title={`#${w.number} ${w.title}`}
            wrap
            detail={
              <Wraps>
                <Status tone={pill.tone} live={pill.live} toned={w.state === 'needs_you'}>
                  {pill.label}
                </Status>
                {head && ` · ${head}`}
              </Wraps>
            }
            accessory={
              <CardMenu
                w={w}
                together
                run={(body, how) => act(`/api/agents/${agent}/watches/act`, { id: w.id, ...body }, how)}
              />
            }
          />
        );
      })}
      <Row
        icon={<GlyphTile icon="eye" />}
        title="Check chat"
        detail={<Wraps>{groupLine(group)}</Wraps>}
        wrap
        chevron={!!group.link}
        render={group.link ? press(openT3(group.link)) : undefined}
      />
    </Group>
  );
}

// Several PRs started together are allowed once: what each reads, any call not marked read-only, the PRs still being
// read and the ones left out, then the Allow (given on the PR that leads the sheet, signed for the sheet as shown).
function BatchPlan({ agent, members }: { agent: string; members: Watch[] }) {
  const act = useAct();
  const w = members.find((m) => m.batch?.lead) ?? members[0];
  const b = w ? sharedSheet(w) : null;
  if (!w || !b) return null;
  const run: Run = (body, how) => act(`/api/agents/${agent}/watches/act`, { id: w.id, ...body }, how);
  const asks = b.pending.flatMap((p) => p.asks.map((a) => ({ ...a, number: p.number })));
  return (
    <Group
      header={b.ready ? `Allow ${plural(b.pending.length, 'watch', 'watches')}?` : 'Reading the pull requests'}
      footer={
        b.ready
          ? 'One Allow covers them all, and only the read tools shown. They check in one chat on a quick model.'
          : 'The Allow shows once every pull request has been read.'
      }
    >
      {b.pending.map((p) => (
        <Row
          key={p.id}
          icon={<GlyphTile icon="eye" tone="info" />}
          title={`#${p.number} ${p.title}`}
          wrap
          detail={<Wraps>{toolsLine(p.reads, p.tools) || 'Reads GitHub only'}</Wraps>}
        />
      ))}
      {asks.map((a) => (
        <Row
          key={`${a.number}/${a.server}/${a.tool}/${a.args}`}
          icon={<GlyphTile icon="alert" tone="warn" />}
          title={`#${a.number} calls ${a.server}/${a.tool}`}
          detail={<CodeText text={a.args} />}
          wrap
        />
      ))}
      {b.waiting > 0 && (
        <Row
          icon={<GlyphTile icon="clock" tone="info" />}
          title={`${plural(b.waiting, 'pull request')} still being read`}
          detail={<Wraps>They join this Allow when they are through.</Wraps>}
          wrap
        />
      )}
      {b.left.map((l) => (
        <Row
          key={l.id}
          icon={<GlyphTile icon="close" />}
          title={`#${l.number} ${l.title}`}
          detail={<Wraps>{`Left out of this Allow: ${l.why}`}</Wraps>}
          wrap
        />
      ))}
      {b.ready && (
        <Row
          icon={<GlyphTile icon="check" tone="accent" />}
          title={`Allow ${b.pending.length === 1 ? 'it' : `all ${b.pending.length}`}`}
          detail="Only the tools shown above"
          variant="action"
          render={press(() => void run({ action: 'confirm', seen: w.seen }))}
        />
      )}
      {members.length > 1 && (
        <Row
          icon={<GlyphTile icon="close" />}
          title="Stop watching them all"
          variant="action"
          render={press(
            () =>
              void run(
                { action: 'stop', all: true },
                {
                  confirm: {
                    title: `Stop watching ${members.length} pull requests?`,
                    text: 'Their checks stop. A fix already opened stays open.',
                    confirm: 'Stop all',
                    danger: true,
                  },
                },
              ),
          )}
        />
      )}
    </Group>
  );
}

function WatchCard({
  agent,
  w,
  together,
  onAnswer,
}: {
  agent: string;
  w: Watch;
  together: boolean;
  onAnswer: (why: 'how' | 'change') => void;
}) {
  const act = useAct();
  const pill = watchPill(w);
  const run: Run = (body, how = {}) => act(`/api/agents/${agent}/watches/act`, { id: w.id, ...body }, how);
  // what a tap opened stays set while its sheet closes, so the sheet keeps its words as it leaves
  const [detail, setDetail] = useState<Detail>({ kind: 'checks' });
  const [shown, setShown] = useState(false);
  const [all, setAll] = useState(false);
  const [asideShown, setAsideShown] = useState<string[]>([]);
  const [unfolded, setUnfolded] = useState<string[]>([]);
  const open = (d: Detail) => () => {
    setDetail(d);
    setShown(true);
  };
  const issues = w.hits.filter((h) => !h.claim);
  const kept = w.claims.filter((c) => c.state !== 'set_aside');
  const asideKinds = [
    {
      kind: 'unconfirmable',
      title: 'Set aside (can’t be checked from production)',
      claims: w.claims.filter((c) => c.state === 'set_aside' && c.setAside === 'unconfirmable'),
    },
    {
      kind: 'owner',
      title: 'Set aside by you',
      claims: w.claims.filter((c) => c.state === 'set_aside' && c.setAside !== 'unconfirmable'),
    },
  ].filter((k) => k.claims.length > 0);
  const activity = activityOf(w);
  const summary = summaryOf(w);
  const head = headLine(w);
  const fixes = w.hits.filter((h) => h.fix?.state === 'waiting_owner');
  return (
    <Stack label={`#${w.number} ${w.title}`}>
      <Group header={w.repo} footer={w.by ? capitalize(w.by.replace(/^the owner/, 'started by you')) : undefined}>
        <Row
          icon={<GlyphTile icon={pill.icon} tone={pill.tone === 'idle' ? undefined : pill.tone} />}
          title={`#${w.number} ${w.title}`}
          wrap
          detail={
            <Wraps>
              <Status tone={pill.tone} live={pill.live} toned={w.state === 'needs_you'}>
                {pill.label}
              </Status>
              {head && ` · ${head}`}
            </Wraps>
          }
          accessory={<CardMenu w={w} together={together} run={run} />}
        />
        <StageTrack stages={stagesOf(w)} label={`#${w.number} on its way to production`} />
        {w.releasedAt > 0 && (
          <Row
            icon={
              <GlyphTile
                icon={summary.tone === 'ok' ? 'check' : summary.tone === 'info' ? 'eye' : 'alert'}
                tone={summary.tone}
              />
            }
            title={summary.line}
            wrap
          />
        )}
        {limitLine(w) && <Row icon={<GlyphTile icon="clock" tone="warn" />} title={limitLine(w)} wrap />}
        {trafficLine(w) && (
          <>
            <Row icon={<GlyphTile icon="clock" tone="info" />} title={trafficLine(w)} wrap />
            <Row
              icon={<GlyphTile icon="close" />}
              title="Stop watching"
              variant="action"
              render={press(() => void run({ action: 'stop' }, stopConfirm(w, together)))}
            />
          </>
        )}
        {w.need && <NeedRows agent={agent} w={w} onAnswer={onAnswer} run={run} />}
        {fixes.map((h) => (
          <FixApprove key={h.id} agent={agent} w={w} hit={h} run={run} />
        ))}
        {w.plan.reads.length > 0 && w.need?.kind !== 'confirm' && (
          <Row
            icon={<GlyphTile icon="eye" />}
            title={checksLine(w)}
            wrap
            chevron
            render={press(open({ kind: 'checks' }))}
          />
        )}
      </Group>
      {kept.length > 0 && (
        <Group header="Claims">
          {kept.map((c) => {
            const chip = claimChip(c);
            return (
              <Row
                key={c.id}
                icon={<GlyphTile icon={chip.icon} tone={chip.tone === 'idle' ? undefined : chip.tone} />}
                title={capitalize(c.text)}
                detail={<Chip chip={chip} />}
                chevron
                render={press(open({ kind: 'claim', id: c.id }))}
              />
            );
          })}
        </Group>
      )}
      {asideKinds.map(({ kind, title, claims }) => (
        <Group key={kind}>
          <Row
            icon={<GlyphTile icon="close" />}
            title={title}
            detail={plural(claims.length, 'claim')}
            chevron
            render={press(() => {
              setAsideShown((was) => (was.includes(kind) ? was.filter((k) => k !== kind) : [...was, kind]));
            })}
          />
          {asideShown.includes(kind) &&
            claims.map((c) => (
              <Row
                key={c.id}
                title={capitalize(c.text)}
                detail={<Wraps>{claimLine(c)}</Wraps>}
                wrap
                chevron
                render={press(open({ kind: 'claim', id: c.id }))}
              />
            ))}
        </Group>
      ))}
      {issues.length > 0 && (
        <Group header="New issues">
          {issues.map((h) => {
            const chip = issueChip(h);
            return (
              <Row
                key={h.id}
                icon={<GlyphTile icon="alert" tone={!isOpenIssue(h) ? undefined : h.severe ? 'bad' : 'warn'} />}
                title={h.title}
                detail={<Chip chip={chip} />}
                chevron
                render={press(open({ kind: 'issue', id: h.id }))}
              />
            );
          })}
        </Group>
      )}
      {activity.length > 0 && (
        <Group header="Activity">
          {(all ? activity : activity.slice(0, ACTIVITY_SHOWN)).flatMap((e) => [
            <ActivityRow
              key={e.key}
              e={e}
              onPress={
                e.kind === 'fold'
                  ? () => {
                      setUnfolded((was) => (was.includes(e.key) ? was.filter((k) => k !== e.key) : [...was, e.key]));
                    }
                  : open(e.kind === 'line' ? { kind: 'entry', id: e.key } : { kind: e.kind, id: e.id ?? '' })
              }
            />,
            ...(unfolded.includes(e.key) ? (e.parts ?? []) : []).map((p) => (
              <ActivityRow key={p.key} e={p} onPress={open({ kind: 'entry', id: p.key })} />
            )),
          ])}
          {activity.length > ACTIVITY_SHOWN && (
            <Row
              title={all ? 'Show fewer' : `Show all ${activity.length}`}
              variant="action"
              render={press(() => {
                setAll(!all);
              })}
            />
          )}
        </Group>
      )}
      <DetailSheet w={w} detail={detail} activity={activity} open={shown} onOpenChange={setShown} run={run} />
    </Stack>
  );
}

// A milestone has a tile in its colour; a routine check is quiet, a plain icon and muted words. A fold of checks opens
// the ones it stands for.
function ActivityRow({ e, onPress }: { e: Entry; onPress: () => void }) {
  return (
    <Row
      icon={
        e.quiet ? (
          <Text as="span" tone="muted">
            <Icon name={e.icon} />
          </Text>
        ) : (
          <GlyphTile icon={e.icon} tone={e.tone === 'idle' ? undefined : e.tone} />
        )
      }
      title={
        e.quiet ? (
          <Text as="span" tone="muted" clamp>
            {e.text}
          </Text>
        ) : (
          e.text
        )
      }
      detail={e.detail}
      value={e.ago}
      chevron={e.kind === 'fold'}
      render={press(onPress)}
    />
  );
}

function Chip({ chip }: { chip: { label: string; tone: 'idle' | 'info' | 'ok' | 'warn' | 'bad'; live?: boolean } }) {
  return (
    <Status tone={chip.tone} live={chip.live}>
      {chip.label}
    </Status>
  );
}

const stopConfirm = (w: Watch, together?: boolean) => ({
  confirm: {
    title: `Stop watching #${w.number}?`,
    text: together
      ? 'Its checks stop; the other pull requests keep going. A fix already opened stays open.'
      : 'Its checks stop. A fix already opened stays open.',
    confirm: 'Stop',
    danger: true,
  },
});

function CardMenu({ w, together, run }: { w: Watch; together?: boolean; run: Run }) {
  const openT3 = useOpenT3();
  return (
    <RowMenu
      label={`#${w.number}: actions`}
      actions={[
        {
          label: 'Open the PR',
          icon: 'external',
          onSelect: () => {
            openOutside(w.url);
          },
        },
        ...(w.link ? [{ label: 'Open its chat', icon: 'chat', onSelect: openT3(w.link) }] : []),
        ...(w.checks.link ? [{ label: 'Open its check chat', icon: 'eye', onSelect: openT3(w.checks.link) }] : []),
        ...(w.state === 'watching' || w.state === 'waiting_release' || w.state === 'armed'
          ? [{ label: 'Check now', icon: 'restart', onSelect: () => void run({ action: 'check' }) }]
          : []),
        ...(canExtend(w)
          ? [{ label: 'Check 1 hour longer', icon: 'clock', onSelect: () => void run({ action: 'extend', hours: 1 }) }]
          : []),
        {
          label: 'Stop watching',
          icon: 'close',
          danger: true,
          onSelect: () => void run({ action: 'stop' }, stopConfirm(w, together)),
        },
      ]}
    />
  );
}

function NeedRows({
  agent,
  w,
  onAnswer,
  run,
}: {
  agent: string;
  w: Watch;
  onAnswer: (why: 'how' | 'change') => void;
  run: Run;
}) {
  const need = w.need;
  if (!need) return null;
  const words = NEED[need.kind];
  const accounts = page(`/agents/${agent}/accounts`);
  if (need.kind === 'signin' || need.kind === 'connect')
    return <Row icon={<GlyphTile icon="key" tone="warn" />} title={words.action} variant="action" render={accounts} />;
  // the sheet above holds this PR's Allow with the others'
  if (need.kind === 'confirm' && sharedSheet(w))
    return (
      <Row
        icon={<GlyphTile icon="check" />}
        title="Allowed with the pull requests above"
        detail="One Allow covers them all"
        wrap
      />
    );
  if (need.kind === 'confirm')
    return (
      <>
        {w.plan.reads.map((server) => (
          <Row
            key={server}
            icon={<GlyphTile icon="eye" tone="info" />}
            title={`Reads ${server}`}
            detail={<Wraps>{w.plan.tools[server]?.join(', ') || 'No read tools'}</Wraps>}
            wrap
          />
        ))}
        {w.asks.map((a) => (
          <Row
            key={`${a.server}/${a.tool}/${a.args}`}
            icon={<GlyphTile icon="alert" tone="warn" />}
            title={`${a.server}/${a.tool}`}
            detail={<CodeText text={a.args} />}
            wrap
          />
        ))}
        <Row
          icon={<GlyphTile icon="check" tone="accent" />}
          title="Allow"
          detail="Only the tools shown above"
          variant="action"
          render={press(() => void run({ action: 'confirm', seen: w.seen }))}
        />
        <Row
          icon={<GlyphTile icon="edit" />}
          title="Change…"
          detail="Say what to check instead"
          variant="action"
          render={press(() => {
            onAnswer('change');
          })}
        />
      </>
    );
  if (need.kind === 'no_signal')
    return (
      <>
        <Row
          icon={<GlyphTile icon="link" tone="accent" />}
          title="Connect a log or error tool…"
          variant="action"
          render={accounts}
        />
        <Row
          icon={<GlyphTile icon="chat" />}
          title={words.action}
          detail="In your words: a dashboard, a command"
          variant="action"
          render={press(() => {
            onAnswer('how');
          })}
        />
      </>
    );
  return (
    <Row
      icon={<GlyphTile icon="restart" tone="warn" />}
      title={words.action}
      variant="action"
      render={press(() => void run({ action: 'retry' }))}
    />
  );
}

// The model a step ran on, said after it: " · on Opus 4.5".
const on = (model: string) => (model ? ` · on ${modelName(model)}` : '');

const REVIEW = { approve: 'approved', changes: 'changes asked', none: 'not reviewed', '': '' } as const;

// A fix waiting on the owner: merged after 6 s unless taken back, as Docket's merge is; or left unmerged.
function FixApprove({ agent, w, hit, run }: { agent: string; w: Watch; hit: WatchHit; run: Run }) {
  const post = usePost();
  const { undoable } = useFeedback();
  const fix = hit.fix;
  if (!fix) return null;
  const url = `/api/agents/${agent}/watches/act`;
  const merge = async () => {
    try {
      await post(url, { id: w.id, action: 'merge', hit: hit.id, seen: fix.sha });
    } catch (e) {
      sayError(e);
      return;
    }
    undoable(`Merging #${fix.pr?.number ?? ''}`, undoBy(), async () => {
      const said = await post(url, { id: w.id, action: 'undo', hit: hit.id, seen: fix.sha });
      return said || 'Undone: nothing was merged.';
    });
  };
  return (
    <>
      <Row
        icon={<GlyphTile icon="check" tone="accent" />}
        title="Merge the fix"
        detail="Squash-merged as you, the commit that was reviewed"
        variant="action"
        render={press(() => void merge())}
      />
      <Row
        icon={<GlyphTile icon="close" />}
        title="Leave it unmerged"
        variant="action"
        render={press(() => void run({ action: 'decline', hit: hit.id }))}
      />
    </>
  );
}

// What a tap opens, in a sheet on a phone and a dialog on a desktop: the full words behind one row.
function DetailSheet({
  w,
  detail,
  activity,
  open,
  onOpenChange,
  run,
}: {
  w: Watch;
  detail: Detail;
  activity: Entry[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  run: Run;
}) {
  const claim = detail.kind === 'claim' ? w.claims.find((c) => c.id === detail.id) : undefined;
  const hit = detail.kind === 'issue' ? w.hits.find((h) => h.id === detail.id) : undefined;
  const entry =
    detail.kind === 'entry'
      ? activity.flatMap((e) => [e, ...(e.parts ?? [])]).find((e) => e.key === detail.id)
      : undefined;
  const title = claim
    ? capitalize(claim.text)
    : hit
      ? hit.title
      : entry
        ? entry.text
        : detail.kind === 'checks'
          ? 'Checks'
          : '';
  return (
    <PageSheet open={open} onOpenChange={onOpenChange} title={title}>
      {claim && <ClaimDetail w={w} c={claim} run={run} />}
      {hit && <IssueDetail hit={hit} />}
      {entry && <EntryDetail w={w} e={entry} />}
      {detail.kind === 'checks' && <ChecksDetail w={w} />}
    </PageSheet>
  );
}

function Evidence({ items }: { items: WatchClaim['evidence'] }) {
  if (!items.length) return null;
  return (
    <Group header="Evidence">
      {items.map((e) => (
        <Row key={e.url} icon={<GlyphTile icon="link" />} title={e.label} wrap chevron render={link(e.url)} />
      ))}
    </Group>
  );
}

// The fix of an issue or a failed claim: its state, its PR (opened from here), who reviewed it.
function FixDetail({ hit }: { hit: WatchHit }) {
  const fix = hit.fix;
  if (!fix) return null;
  const pill = FIX_STATE[fix.state];
  return (
    <Group header="Fix">
      <Row
        icon={<GlyphTile icon={pill.icon} tone={pill.tone === 'idle' ? undefined : pill.tone} />}
        title={fix.pr ? `#${fix.pr.number}` : pill.label}
        wrap
        detail={
          <Wraps>
            <Status tone={pill.tone} live={pill.live}>
              {pill.label}
            </Status>
            {[REVIEW[fix.review], (fix.why || fix.summary).replace(/\.$/, '')].filter(Boolean).map((s) => ` · ${s}`)}
            {on(hit.models.fix)}
          </Wraps>
        }
        chevron={!!fix.pr}
        render={fix.pr ? link(fix.pr.url) : undefined}
      />
    </Group>
  );
}

// A claim: its status, what the last check said and why, how a check sees it, then what the model found.
function ClaimDetail({ w, c, run }: { w: Watch; c: WatchClaim; run: Run }) {
  const chip = claimChip(c);
  const hit = w.hits.find((h) => h.claim === c.id);
  return (
    <>
      <Group>
        <Row title="Status" trailing={<Chip chip={chip} />} />
        <Row title="Last check" detail={<Wraps>{claimLine(c)}</Wraps>} wrap />
        {c.how && <Row title="Checked in" detail={<Wraps>{c.how}</Wraps>} wrap />}
        {c.report && <Row title="What I found" detail={<Wraps>{`${c.report}${on(w.models.look)}`}</Wraps>} wrap />}
      </Group>
      {c.waiting && !watchOver(w) && (
        <Group footer="For a claim production can never show, such as tables that were dropped. The watch stops waiting for it; you can put it back.">
          <Row
            icon={<GlyphTile icon="close" />}
            title="Set aside"
            variant="action"
            render={press(() => void run({ action: 'aside', claim: c.id }))}
          />
        </Group>
      )}
      {c.state === 'set_aside' && !watchOver(w) && (
        <Group>
          <Row
            icon={<GlyphTile icon="restart" />}
            title="Put it back"
            variant="action"
            render={press(() => void run({ action: 'aside', claim: c.id, undo: true }))}
          />
        </Group>
      )}
      <Evidence items={c.evidence} />
      {hit && <FixDetail hit={hit} />}
    </>
  );
}

// Something new that broke since the release: what a check saw, when, the model that looked into it, and its fix.
function IssueDetail({ hit }: { hit: WatchHit }) {
  const chip = issueChip(hit);
  const seen = [
    hit.isNew ? 'New since release' : 'Worse since release',
    `first seen ${timeOfDay(hit.first)}`,
    `last ${ago(hit.last)}`,
  ].join(' · ');
  return (
    <>
      <Group>
        <Row title="Status" trailing={<Chip chip={chip} />} />
        {hit.why && <Row title="What the check saw" detail={<Wraps>{hit.why}</Wraps>} wrap />}
        <Row title="Seen" detail={<Wraps>{seen}</Wraps>} wrap />
        {hit.fix?.verdict && hit.fix.summary && (
          <Row title="What it is" detail={<Wraps>{hit.fix.summary}</Wraps>} wrap />
        )}
        {hit.models.triage && <Row title="Looked into by" detail={modelName(hit.models.triage)} />}
      </Group>
      <Evidence items={hit.evidence} />
      <FixDetail hit={hit} />
    </>
  );
}

// One line of the activity: when, what it said, and for a check its chat.
function EntryDetail({ w, e }: { w: Watch; e: Entry }) {
  const openT3 = useOpenT3();
  const run = e.run;
  return (
    <Group>
      <Row title="When" detail={exact(e.at)} />
      <Row title={run ? 'What it said' : 'What happened'} detail={<Wraps>{e.text}</Wraps>} wrap />
      {run?.state === 'missed' && run.why && (
        <Row title="Why it didn’t come back" detail={<Wraps>{run.why}</Wraps>} wrap />
      )}
      {run && w.checks.link && (
        <Row
          icon={<GlyphTile icon="eye" />}
          title="Open the check chat"
          variant="action"
          render={press(openT3(w.checks.link))}
        />
      )}
    </Group>
  );
}

// The checks' settings: when they run, what they read and the model, what else they watch for, the check chat.
function ChecksDetail({ w }: { w: Watch }) {
  const openT3 = useOpenT3();
  const c = w.checks;
  return (
    <>
      <Group>
        <Row title="Schedule" detail={<Wraps>{checksLine(w)}</Wraps>} wrap />
        {c.model && <Row title="Runs on" detail={modelName(c.model)} />}
        {c.note && <Row title="Last check" detail={<Wraps>{c.note}</Wraps>} wrap />}
        {w.models.explore && <Row title="PR read by" detail={modelName(w.models.explore)} />}
        {w.budget.wakes > 0 && <Row title="Looks" detail={String(w.budget.wakes)} />}
      </Group>
      <Group header="Reads">
        {w.plan.reads.map((server) => (
          <Row
            key={server}
            icon={<GlyphTile icon="eye" tone="info" />}
            title={server}
            detail={<Wraps>{w.plan.tools[server]?.join(', ') || 'No read tools'}</Wraps>}
            wrap
          />
        ))}
      </Group>
      {w.plan.watchFor.length > 0 && (
        <Group header="Also watching for">
          {w.plan.watchFor.map((f) => (
            <Row key={f.title} title={f.title} detail={<Wraps>{f.how}</Wraps>} wrap />
          ))}
        </Group>
      )}
      {c.link && (
        <Group>
          <Row
            icon={<GlyphTile icon="eye" />}
            title="Open the check chat"
            variant="action"
            render={press(openT3(c.link))}
          />
        </Group>
      )}
    </>
  );
}

function StartSheet({
  agent,
  repoHours,
  open,
  onOpenChange,
}: {
  agent: string;
  repoHours: Record<string, number>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const act = useAct();
  const [text, setText] = useState('');
  const [picked, setPicked] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const { prs, bad, filled } = readPulls(text);
  const hours = picked ?? defaultHours(prs, repoHours);
  const wrong = badLinesLine({ bad, filled });
  return (
    <FormSheet
      open={open}
      onOpenChange={onOpenChange}
      title="Watch"
      submit="Watch"
      busy={busy}
      canSubmit={prs.length > 0 && bad.length === 0}
      onSubmit={() => {
        setBusy(true);
        void act(`/api/agents/${agent}/watches/start`, { prs, hours })
          .then((ok) => {
            if (ok) {
              setText('');
              setPicked(null);
              onOpenChange(false);
            }
          })
          .finally(() => {
            setBusy(false);
          });
      }}
    >
      <Stack gap="tight">
        <AreaField
          aria-label="Pull requests"
          aria-invalid={wrong ? true : undefined}
          placeholder="Paste PR links, one per line"
          inputMode="url"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
          }}
        />
        <FieldNote bad={!!wrong}>
          {wrong ||
            (prs.length > 1
              ? `One Allow for all ${prs.length}; their checks share one chat.`
              : 'Followed to production, then checked there.')}
        </FieldNote>
      </Stack>
      <Stack gap="tight">
        <GroupHeader>Check production for</GroupHeader>
        <SegmentedControl
          aria-label="Check production for"
          stretch
          value={String(hours)}
          onValueChange={(v) => {
            setPicked(Number(v));
          }}
        >
          {hourChoices(hours).map((h) => (
            <SegmentedControlItem key={h} value={String(h)}>
              {`${h}${NBSP}h`}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
      </Stack>
    </FormSheet>
  );
}

const ASK = {
  how: {
    title: 'How do you check it?',
    label: 'How you check production',
    placeholder: 'The Grafana board “API errors”, or kubectl logs on the api pods',
  },
  change: {
    title: 'What should it check?',
    label: 'What to check instead',
    placeholder: 'Check the p95 of /board, not the whole API',
  },
};

function AnswerSheet({ agent, answering, onClose }: { agent: string; answering: Answering; onClose: () => void }) {
  const act = useAct();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const ask = ASK[answering?.why ?? 'how'];
  return (
    <FormSheet
      open={answering !== null}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      title={ask.title}
      submit="Send"
      busy={busy}
      canSubmit={!!text.trim()}
      onSubmit={() => {
        if (!answering) return;
        setBusy(true);
        void act(`/api/agents/${agent}/watches/act`, { id: answering.watch.id, action: 'answer', text: text.trim() })
          .then((ok) => {
            if (ok) {
              setText('');
              onClose();
            }
          })
          .finally(() => {
            setBusy(false);
          });
      }}
    >
      <BodyField
        aria-label={ask.label}
        placeholder={ask.placeholder}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
        }}
      />
    </FormSheet>
  );
}
