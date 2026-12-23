// What `agentctl update` is made of that needs no machine: the record it keeps, the machine of an agent's step while the
// update waits for it, and the lines it says and shows (the command, command.ts, runs them in order).
import { join } from 'node:path';
import { plural } from '@agentlab/core/text-rules';
import { hubUrls } from '@agentlab/platform/cluster';
import type { Cluster } from '@/core/config.ts';
import { g } from '@/core/util.ts';
import { elapsed, type NextStep } from '@/core/utils/look.ts';
import { machine } from '@/core/utils/machine.ts';
import type { codeindex } from '@/features/code-index/index.ts';
import type { template } from '@/features/companions/index.ts';
import type { Applied } from '@/features/apply/index.ts';
import type { convert } from '@/features/storage/index.ts';
import type { Step, UpdateState } from '@/features/updates/machine.ts';
import type { Stuck } from './codekey.ts';
import { HEAVY_WAIT_S } from './safeupdate.ts';

export const CHECK_EVERY_S = 300;

export const APPLY_VERIFIED = 'apply';
export const NOTHING: Applied = { changed_files: [], companion_templates: {}, conversions: [] };

// The steps of an update that apply leaves to it (it restarts the services in place and merges the companions' templates
// itself only when run alone): their code is no part of what the apply in an update does.
export const OTHER_STEPS = [
  'apps/agentctl/src/features/updates/reload.service.ts',
  'apps/agentctl/src/features/updates/agentreload.service.ts',
  'apps/agentctl/src/features/updates/utils/reload.ts',
  'apps/agentctl/src/features/updates/utils/agentreload.ts',
  'apps/agentctl/src/features/companions/index.ts',
];
export const APPLY_ENTRY = 'apps/agentctl/src/features/apply/command.ts';
export const WORKSPACE_FILES = ['package.json', 'bun.lock', 'bunfig.toml'];

// When the update began, carried over the re-run on the pulled code so the summary times all of it.
export const STARTED_ENV = 'AGENTLAB_UPDATE_STARTED';
// When the launcher began this run: the release it built first is part of the update's time.
export const LAUNCHED_ENV = 'AGENTLAB_LAUNCHED';

// failed: an exception; deferred: an agent still waits for its update; postponed: heavy work ran (nothing deployed);
// held: HEAD's release was rolled back before; rolled_back: it came up unhealthy and the last good release is back
export type Outcome = 'ok' | 'deferred' | 'failed' | 'postponed' | 'held' | 'rolled_back';
export type OnBusy = 'defer' | 'resume';
export type AgentStep = 'pending' | 'updated' | 'resumed' | 'deferred';

// An agent's step while an update waits for it (waitForAgents):
//   pending   apply left it out because a T3 turn was running     updated   it went idle, so it was deployed
//   resumed   still busy at the deadline, restarted anyway (on_busy = 'resume'; T3 resumes its cut-off turns)
//   deferred  still busy at the deadline: its update waits for the next run
export const STEP = machine<AgentStep>('agent update', {
  pending: ['updated', 'resumed', 'deferred'],
  updated: [],
  resumed: [],
  deferred: [],
});

// state/update.json: the last update's outcome (a failed one carries only at, scheduled, result, error, commit).
export interface UpdateRecord {
  at?: string;
  scheduled?: boolean;
  result?: Outcome;
  error?: string;
  commit_from?: string;
  commit?: string;
  agents_updated?: string[];
  agents_deferred?: string[];
  agents_stuck?: Stuck[]; // agents whose programs would not stop: not reloaded, for a person to restart
  chats_resumed?: Record<string, string[]>;
  companion_templates?: Record<string, template.Result>;
  conversions?: convert.Launch[]; // error names those that did not start
  state?: UpdateState; // where the update machine ended (machine.ts)
  steps?: Step[];
  release?: string; // the release it ran, by name
  rolled_back_to?: string;
  code_index?: codeindex.Report; // the code index's program and indexes in each place a coding agent runs, after the deploy
  next?: NextStep[]; // what is left to do (nextSteps), for --json; not kept in update.json
}

// Where each pending agent ended up: updated (idle, or restarted anyway), deferred, and the chats cut off.
export interface Waited {
  updated: string[];
  deferred: string[];
  resumed: Record<string, string[]>;
}

export interface UpdateOptions {
  scheduled?: boolean;
  pulled?: boolean;
  argv?: string[];
  resumeNow?: boolean;
  force?: boolean; // deploy even while heavy work runs
  verbose?: boolean; // every detail, as before; else a line per step (steps.ts)
}

export const statePath = (cfg: Cluster): string => join(cfg.data, 'state', 'update.json');
export const logPath = (cfg: Cluster): string => join(cfg.data, 'state', 'update.log');

// "3 merged, 1 asked to merge" for the companions whose template changed; '' when every one is up to date.
export function templatesLine(results: Record<string, template.Result>): string {
  const counts = new Map<string, number>();
  for (const r of Object.values(results)) {
    const what = r.asked_agent ? 'agent asked' : r.result;
    if (what !== 'up-to-date') counts.set(what, (counts.get(what) ?? 0) + 1);
  }
  return [...counts].map(([what, n]) => `${n} ${what}`).join(', ');
}

// What the agents ended at: "4/4 healthy", "3/4 healthy, 1 waits (busy)".
export function agentsLine(healthy: number, total: number, waited: Waited): string {
  const busy = waited.deferred.length ? `, ${waited.deferred.length} waits (busy)` : '';
  return `${healthy}/${total} healthy${busy}`;
}

// The closing line: how long it took, whether anything rolled out, and whether a failure would have been rolled back.
export function summaryLine(seconds: number, rolledOut: boolean, armed: boolean): string {
  const took = elapsed(seconds);
  return [
    rolledOut ? `rolled out in ${took}` : `nothing changed, checked in ${took}`,
    ...(armed ? ['rollback armed'] : []),
  ].join(' · ');
}

// What the update fails with when agents were left unreloaded: it did everything else.
export function stuckError(stuck: Stuck[]): string {
  const left = stuck.map((s) => `agent ${s.agent}: ${s.why} (restart it: docker restart ${s.container})`);
  return `everything else was updated, but ${left.join('; ')}. \`agentctl update --resume\` retries just ${left.length === 1 ? 'it' : 'them'} (and restarts a busy agent whole, T3 resumes its turns)`;
}

// Whether the host agent's sign-ins are worth checking in what an update ended at.
export function signInsMatter(cfg: Cluster, r: UpdateRecord): boolean {
  return cfg.host_agent.enabled && r.result !== 'held' && r.result !== 'postponed';
}

// What is left for someone to do after this update, each with the command or link that does it; none when all is well.
// `signedOut`: the host agent's providers it is not signed in to; `held`: the dependency upgrades held back.
export function nextStepsOf(cfg: Cluster, r: UpdateRecord, signedOut: string[], held: number): NextStep[] {
  const hub = hubUrls(cfg).url;
  const out: NextStep[] = [];
  for (const [name, t] of Object.entries(r.companion_templates ?? {})) {
    if (!t.asked_agent) continue;
    const agent = cfg.companions.find((c) => c.name === name)?.agent ?? 'its agent';
    const what = t.result === 'conflict' ? 'merge its new template' : 'port its Python changes';
    out.push({ what: `${agent} was asked to ${what} for ${name}: check it went in`, run: `${hub}/companions/${name}` });
  }
  const busy = r.agents_deferred ?? [];
  if (busy.length) {
    out.push({
      what: `${busy.join(', ')} still busy: the update waits for the next run, or restart now (T3 resumes the turn)`,
      run: 'agentctl update --resume',
    });
  }
  for (const s of r.agents_stuck ?? [])
    out.push({ what: `agent ${s.agent}: ${s.why}`, run: `docker restart ${s.container}` });
  if (r.result === 'held') {
    out.push({
      what: `release ${r.release ?? ''} is held after a rollback: deploy it anyway`,
      run: 'agentctl update --force',
    });
  }
  if (r.result === 'postponed')
    out.push({ what: 'heavy work is running: update anyway', run: 'agentctl update --force' });
  for (const c of r.conversions ?? []) {
    if (!c.started) out.push({ what: `the ${c.disk} disk conversion did not start`, run: 'agentctl status' });
  }
  if (signedOut.length) {
    out.push({
      what: `the host agent is not signed in to ${signedOut.join(', ')}: sign in on its Sign-ins page`,
      run: hub,
    });
  }
  out.push(...(r.code_index?.next ?? []));
  if (held) {
    out.push({
      what: `${plural(held, 'dependency upgrade')} held back by a failing check`,
      run: 'agentctl doctor',
    });
  }
  return out;
}

// What the safe-update checks say now: heavy work, and where a failed deploy would go back to.
export function guardLines(heavy: string[], current: string, good: string | null, held: string): string[] {
  const out = [
    heavy.length
      ? `heavy work running: ${heavy.join('; ')}: a scheduled update would wait up to ${g(HEAVY_WAIT_S / 3600)} h ` +
        'for it, one by hand refuses without --force'
      : 'heavy work: none, an update would deploy now',
    `release: current ${current || 'none'}, last good ${good ?? 'not recorded yet (the release an update starts from)'}` +
      '; a deploy that comes up unhealthy goes back to the last good one',
  ];
  if (held) out.push(`held: ${held} was rolled back; it is not deployed again until HEAD or the dependencies move on`);
  return out;
}

// What a pull that cannot go on says.
export const notCheckout = (checkout: string): string =>
  `${checkout} is not a git checkout: clone the repo there (git clone <url> ${checkout}) to update it`;

export const localChanges = (checkout: string, branch: string, files: string): string =>
  `${checkout} has local changes origin/${branch} does not have (${files}); update never overwrites them: keep ` +
  `them aside with \`git -C ${checkout} stash\`, or drop them with \`git -C ${checkout} checkout -- ${files}\``;

export const cannotFastForward = (checkout: string, branch: string): string =>
  `${checkout} has commits that origin/${branch} does not: it cannot fast-forward, so nothing changed`;

export const noSignersFile = (file: string): string =>
  `[updates] signers_file ${file} cannot be read: nothing was updated; fix the path or empty the setting`;

export const notSshSigned = (branch: string, commit: string): string =>
  `origin/${branch} (${commit}) has no SSH signature: nothing was updated; [updates] signers_file takes SSH-signed ` +
  `commits only (GPG signatures, including GitHub's web-flow merge signature, are refused)`;

export const notSigned = (branch: string, commit: string, file: string, why: string): string =>
  `origin/${branch} (${commit}) is not signed by a key in ${file}: nothing was updated` + (why ? ` (git: ${why})` : '');

// The result of the pull step: "abc1234 current" or "abc1234 → def5678".
export const pullResult = ([before, after]: [string, string]): string =>
  before === after ? `${after} current` : `${before} → ${after}`;
