import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { api } from '@/shared/api/client';
import { useDocketImport } from '@/features/docket/api/docket';
import type { BoardKind as DocketBoardKind, LinearTeam as DocketLinearTeam } from '@agentlab/core/docket';
import type { JobView } from '@agentlab/core/jobs';
import { thousands } from '@/shared/utils/format';
import {
  Button,
  Group,
  Icon,
  Progress,
  Row,
  SegmentedControl,
  SegmentedControlItem,
  BrandTile,
  choose,
  GlyphTile,
  Inline,
  LiveLine,
  link,
  PageSheet,
  say,
  TextField,
} from '@agentlab/ui';
// where a person makes a personal API key in Linear
export const LINEAR_KEYS = 'https://linear.app/settings/account/security';

type Step = 'key' | 'team' | 'board' | 'import';

const issues = (n: number) => `${thousands(n)} ${n === 1 ? 'issue' : 'issues'}`;

// the job's { done, total }, once it knows the total
function progressOf(job: JobView | undefined): { done: number; total: number } | null {
  const p = job?.progress;
  if (typeof p !== 'object' || p === null || typeof p.total !== 'number') return null;
  return { done: typeof p.done === 'number' ? p.done : 0, total: p.total };
}

/** The import's job in words: how far it got. */
export function importLine(job: JobView | undefined): string {
  const p = progressOf(job);
  if (!job || job.state === 'waiting' || job.state === 'delayed') return 'Starting the import…';
  if (job.state === 'completed') return p ? `Imported ${issues(p.total)}.` : 'Imported.';
  if (!p?.total) return 'Fetching the team’s issues from Linear…';
  return `Importing ${thousands(p.done)} of ${issues(p.total)}`;
}

/** A board from a Linear team, in four steps: a personal API key (checked by Docket, kept for the board's sync and
 * never shown again), the team, the kind of board and its name, then the import's progress until the board opens. */
export function ImportLinear({ onClose }: { onClose: (board?: string) => void }) {
  const [step, setStep] = useState<Step>('key');
  const [key, setKey] = useState('');
  const [teams, setTeams] = useState<DocketLinearTeam[]>([]);
  const [team, setTeam] = useState('');
  const [kind, setKind] = useState<DocketBoardKind>('team');
  const [name, setName] = useState('');
  const [ownName, setOwnName] = useState(false);
  const [made, setMade] = useState<{ board: string; job: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const picked = teams.find((t) => t.id === team);

  const check = async () => {
    if (!key.trim() || busy) return;
    setBusy(true);
    setProblem('');
    try {
      const { teams: seen } = await api.docketLinearTeams(key.trim());
      setTeams(seen);
      setTeam((t) => (seen.some((s) => s.id === t) ? t : (seen[0]?.id ?? '')));
      setStep('team');
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const create = async () => {
    if (!picked || !name.trim() || busy) return;
    setBusy(true);
    setProblem('');
    try {
      const out = await api.docketLinearImport({ key: key.trim(), team: picked.id, kind, name: name.trim() });
      setKey(''); // Docket keeps it now
      setMade({ board: out.board, job: out.job });
      setStep('import');
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const back = (to: Step) => {
    setProblem('');
    setStep(to);
  };
  const toBoard = () => {
    // the name follows the team until the person writes their own
    if (picked && !ownName) setName(picked.name);
    setStep('board');
  };

  return (
    <PageSheet
      open
      onOpenChange={(o) => {
        if (!o) onClose(made?.board);
      }}
      title="Import from Linear"
    >
      {step === 'key' && (
        <Group
          header="Bring a Linear team onto a board"
          footer="Docket checks the key, keeps it for this board’s sync and never shows it again; changes it makes in Linear show as you."
        >
          <Row
            icon={<BrandTile name="linear" />}
            title="API key"
            trailing={
              <TextField
                aria-label="Linear API key"
                type="password"
                placeholder="lin_api_…"
                value={key}
                onChange={(e) => {
                  setKey(e.target.value);
                }}
                onKeyDown={(e) => e.key === 'Enter' && void check()}
              />
            }
          />
          <Row
            variant="action"
            icon={<Icon name="external" />}
            title="Make a key in Linear’s settings"
            render={link(LINEAR_KEYS)}
          />
        </Group>
      )}
      {step === 'team' && (
        <Group
          header={teams.length === 1 ? 'The key sees one team' : `The key sees ${teams.length} teams`}
          footer="Its issues, workflow and comments come in; changes go both ways from then on."
        >
          {teams.map((t) => (
            <Row
              key={t.id}
              icon={<GlyphTile icon={t.id === team ? 'check' : 'people'} tone={t.id === team ? 'accent' : undefined} />}
              title={t.name}
              detail={`${t.key} · ${issues(t.issues)}`}
              render={choose(t.id === team, () => {
                setTeam(t.id);
              })}
            />
          ))}
        </Group>
      )}
      {step === 'board' && picked && (
        <>
          <SegmentedControl
            aria-label="Kind of board"
            value={kind}
            onValueChange={(v) => {
              setKind(v === 'private' ? 'private' : 'team');
            }}
          >
            <SegmentedControlItem value="team">Team</SegmentedControlItem>
            <SegmentedControlItem value="private">Private</SegmentedControlItem>
          </SegmentedControl>
          <Group
            footer={`${kind === 'team' ? 'You own it and add people as owners, members or viewers.' : 'Only you ever see it; admins see how many issues it has, never what.'} Linear’s workflow becomes its statuses, and each issue keeps its Linear key.`}
          >
            <Row
              title="Board name"
              trailing={
                <TextField
                  aria-label="Board name"
                  placeholder={picked.name}
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    setOwnName(true);
                  }}
                  onKeyDown={(e) => e.key === 'Enter' && void create()}
                />
              }
            />
          </Group>
        </>
      )}
      {step === 'import' && made && <Imported made={made} onClose={onClose} />}
      {problem && (
        <Group>
          <Row icon={<GlyphTile icon="alert" tone="bad" />} title={<span role="alert">{problem}</span>} wrap />
        </Group>
      )}
      {step !== 'import' && (
        <Inline gap="sm" justify="between">
          {step !== 'key' ? (
            <Button
              variant="plain"
              onClick={() => {
                back(step === 'board' ? 'team' : 'key');
              }}
            >
              Back
            </Button>
          ) : (
            <span />
          )}
          <Button
            variant="filled"
            disabled={
              step === 'key' ? !key.trim() || busy : step === 'team' ? !picked : !picked || !name.trim() || busy
            }
            onClick={() => {
              if (step === 'key') void check();
              else if (step === 'team') toBoard();
              else void create();
            }}
          >
            {step !== 'board' ? 'Continue' : picked?.issues ? `Import ${issues(picked.issues)}` : 'Create board'}
          </Button>
        </Inline>
      )}
    </PageSheet>
  );
}

/** The import's job, followed until it ends: then the board opens, or what went wrong is said. */
function Imported({ made, onClose }: { made: { board: string; job: string }; onClose: (board?: string) => void }) {
  const navigate = useNavigate();
  const job = useDocketImport(made.job).data?.job;
  const p = progressOf(job);
  const ended = job?.state === 'failed' || job?.state === 'cancelled';
  useEffect(() => {
    if (job?.state !== 'completed') return;
    say(importLine(job));
    void navigate(`/docket/${made.board}`);
  }, [job, navigate, made.board]);
  return (
    <>
      <Group
        footer={
          ended
            ? `${made.board} is made and syncs every 30 seconds from now on, so the rest comes in on its own.`
            : `${made.board} is made. The import keeps going if you close this: issues show on the board as they come in.`
        }
      >
        <Row
          icon={<GlyphTile icon={ended ? 'alert' : 'restart'} tone={ended ? 'bad' : 'info'} />}
          title={<output>{ended ? 'The import stopped' : importLine(job)}</output>}
          detail={
            ended
              ? (job.failedReason ?? 'Linear stopped answering.')
              : job?.state === 'retrying'
                ? `Trying again shortly: ${job.failedReason ?? ''}`
                : undefined
          }
          wrap
        />
        {!ended && (
          <Row
            title={p?.total ? <Progress value={(100 * p.done) / p.total} label="Imported" /> : <LiveLine inline />}
          />
        )}
      </Group>
      <Button
        variant={ended ? 'filled' : 'gray'}
        onClick={() => {
          onClose(made.board);
        }}
      >
        {`Open ${made.board}`}
      </Button>
    </>
  );
}
