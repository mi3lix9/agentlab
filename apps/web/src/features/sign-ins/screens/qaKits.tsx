import { useState } from 'react';
import { Button, FieldNote, GlyphTile, Group, PageSheet, press, Row, SkeletonRows, Wraps } from '@agentlab/ui';
import type { QaKit } from '@agentlab/core/qa-kits';
import { useQaKits } from '@/shared/api/queries';
import { useOpenT3 } from '@/shared/api/t3';
import { useAct } from '@/shared/hooks/act';
import { duration, monthDay, plural } from '@/shared/utils/format';

const FOOTER =
  'Scripts that bring a repository’s app up for QA in reviews. The agent makes them from its old reviews; they stay on this agent.';
const WHAT =
  'A QA kit brings this repository’s app up for a review’s QA and takes it down again. With one, reviews don’t write those scripts each time.';

const toLearn = (n: number) => (n ? `${plural(n, 'review')} to learn from` : 'no reviews to learn from');

function madeLine(kit: NonNullable<QaKit['kit']>): string {
  const from = kit.reviews === null ? '' : ` from ${plural(kit.reviews, 'review')}`;
  // seconds up to two minutes: how fast a kit is, is the point
  const took = (s: number) => (s < 120 ? `${Math.round(s)} s` : duration(s * 1000));
  const up = kit.upSeconds === null ? '' : ` · app up in ${took(kit.upSeconds)}`;
  return `Made ${monthDay(kit.made)}${from}${up}`;
}

// The repository's state in words, for its row and its sheet.
function stateLine({ run, kit, reviews }: QaKit): string {
  if (run?.state === 'making') return `Being made for ${duration(Date.now() - run.since)}`;
  if (run?.state === 'failed') return `Failed: ${run.why}`;
  return kit ? madeLine(kit) : `None yet · ${toLearn(reviews)}`;
}

function StateTile({ repo }: { repo: QaKit }) {
  if (repo.run?.state === 'making') return <GlyphTile icon="clock" />;
  if (repo.run?.state === 'failed') return <GlyphTile icon="alert" tone="warn" />;
  return repo.kit ? <GlyphTile icon="check" tone="ok" /> : <GlyphTile icon="plus" />;
}

/** The agent's repositories and their QA kits. */
export function QaKitsGroup({ agent }: { agent: string }) {
  const read = useQaKits(agent);
  const [shown, setShown] = useState('');
  const repos = read.data?.repos;
  const open = repos?.find((r) => r.repo === shown);
  return (
    <>
      <Group header="QA kits" footer={FOOTER}>
        {read.isError && !repos ? (
          <Row icon={<GlyphTile icon="alert" tone="warn" />} title="Can’t read the QA kits" wrap />
        ) : !repos ? (
          <SkeletonRows count={1} />
        ) : repos.length === 0 ? (
          <Row icon={<GlyphTile icon="folder" />} title="No project with a GitHub repository" wrap />
        ) : (
          repos.map((r) => (
            <Row
              key={r.repo}
              icon={<StateTile repo={r} />}
              title={<Wraps>{r.repo}</Wraps>}
              detail={<Wraps>{stateLine(r)}</Wraps>}
              wrap
              chevron
              render={press(() => {
                setShown(r.repo);
              })}
            />
          ))
        )}
      </Group>
      {open && (
        <QaKitSheet
          key={open.repo}
          agent={agent}
          repo={open}
          refresh={read.refetch}
          onClose={() => {
            setShown('');
          }}
        />
      )}
    </>
  );
}

function QaKitSheet({
  agent,
  repo,
  refresh,
  onClose,
}: {
  agent: string;
  repo: QaKit;
  refresh: () => Promise<unknown>;
  onClose: () => void;
}) {
  const act = useAct();
  const openT3 = useOpenT3();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const making = repo.run?.state === 'making';
  const ask = async () => {
    setPending(true);
    setError('');
    const action = making ? 'stop' : 'make';
    const done = await act(
      `/api/agents/${agent}/qa-kits`,
      { action, repo: repo.repo },
      { refusal: true, refused: setError },
    );
    if (done) await refresh(); // the button waits until the row says what happened
    setPending(false);
  };
  return (
    <PageSheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={repo.repo}
    >
      <Group footer={WHAT}>
        <Row icon={<StateTile repo={repo} />} title={<Wraps>{stateLine(repo)}</Wraps>} wrap />
        {repo.run?.chat && (
          <Row icon={<GlyphTile icon="chat" />} title="Open the chat" chevron render={press(openT3(repo.run.chat))} />
        )}
      </Group>
      {repo.kit && (
        <Group header="What’s in it">
          {repo.kit.tools.length === 0 ? (
            <Row icon={<GlyphTile icon="folder" />} title="No list of its tools yet" wrap />
          ) : (
            repo.kit.tools.map((t) => (
              <Row key={t.file} title={<Wraps>{t.file}</Wraps>} detail={<Wraps>{t.what}</Wraps>} wrap />
            ))
          )}
        </Group>
      )}
      <Button variant={making ? 'tinted' : 'filled'} loading={pending} onClick={() => void ask()}>
        {making ? 'Stop' : repo.kit ? 'Make it again' : 'Make QA kit'}
      </Button>
      {error && <FieldNote bad>{error}</FieldNote>}
    </PageSheet>
  );
}
