// A board's Linear settings (board_linear, its teams, its re-sync job) as a board carries them, and the columns they are
// written as.
import type { boardLinear, LinearPerson, LinearRepair, LinearSettings, linearJobs } from '@/features/boards/schema.ts';

export const LINEAR_OFF: LinearSettings = {
  on: false,
  team: '',
  label: '',
  comments: true,
  state: 'off',
  note: '',
  at: 0,
  cursor: 0,
  teams: [],
};

type SettingsRow = typeof boardLinear.$inferSelect;
type JobRow = typeof linearJobs.$inferSelect;

function personOf(id: string, name: string, email: string, avatar: string): LinearPerson | undefined {
  return id ? { id, name, email, avatar } : undefined;
}

export function repairOf(job: JobRow): LinearRepair {
  return { state: job.state, done: job.done, total: job.total, changed: job.changed, at: job.atMs, note: job.note };
}

export function settingsOf(
  row: SettingsRow | null,
  teams: LinearSettings['teams'],
  repair: LinearRepair | undefined,
): LinearSettings {
  if (!row) return { ...LINEAR_OFF, teams };
  const me = personOf(row.meId, row.meName, row.meEmail, row.meAvatar);
  const settings: LinearSettings = {
    on: row.on,
    team: row.team,
    label: row.label,
    comments: row.comments,
    state: row.state,
    note: row.note,
    at: row.lastOkMs,
    cursor: row.cursorMs,
    teams,
    repaired: row.repaired,
  };
  if (row.keyBy) settings.by = row.keyBy;
  if (me) settings.me = me;
  if (repair) settings.repair = repair;
  return settings;
}

export function settingsValues(s: LinearSettings) {
  return {
    on: s.on,
    team: s.team,
    label: s.label,
    comments: s.comments,
    state: s.state,
    note: s.note,
    lastOkMs: s.at,
    cursorMs: s.cursor,
    keyBy: s.by ?? '',
    meId: s.me?.id ?? '',
    meName: s.me?.name ?? '',
    meEmail: s.me?.email ?? '',
    meAvatar: s.me?.avatar ?? '',
    repaired: s.repaired ?? 0,
  };
}

// Whether the kept teams are the ones given (a write that changes nothing is skipped).
export function sameTeams(kept: LinearSettings['teams'], teams: LinearSettings['teams']): boolean {
  return (
    kept.length === teams.length &&
    teams.every((t) => kept.some((k) => k.id === t.id && k.name === t.name && k.key === t.key))
  );
}

// The re-sync job's columns, for a state that is a job's (not '': no re-sync).
export function repairValues(r: LinearRepair, state: Exclude<LinearRepair['state'], ''>) {
  return { state, done: r.done, total: r.total, changed: r.changed, atMs: r.at, note: r.note };
}
