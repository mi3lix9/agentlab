// codebase-memory-mcp, the program behind the code index every coding agent's chats ask over MCP, in each place a coding
// agent runs: the agent image, each agent's container (which runs that image) and the host agent (its own install,
// hostagent.ts). versions.json pins one version for all of them (pins.ts), so a place that runs another version, or
// none, is a failure to fix, never a silent warning. Each place's Accounts app reports its projects' indexes (counts
// only, `Summary.codeIndex`): `agentctl update` shows them as one line and `agentctl doctor` as a check per place.
// Companions run no coding agent (their work runs in their agent's chats), so they have no code index. Asking each
// place is service.ts and probe.service.ts; what follows is the rules over what they found.
import { plural } from '@agentlab/platform/utils/text';
import { CodeIndexHealth, KEY_HEADER } from '@agentlab/core/accounts';
import { pins } from '@/features/stacks/index.ts';
import type { NextStep, Tone } from '@/core/utils/look.ts';
import { isObject } from '@/core/util.ts';

export type Verdict = 'ok' | 'off' | 'warn' | 'bad';

export interface Place {
  id: string; // its doctor check
  name: string; // "agent image", "sara", "host agent"
  version: string | null; // what `codebase-memory-mcp --version` printed there; null when missing or it does not run
  runs: boolean; // that output names the pin
  index: CodeIndexHealth | null; // its Accounts app's report; null for the image or when there is none
  verdict: Verdict;
  problem: string; // what is wrong; '' when ok or off
  fix: string; // the command (or link) that fixes it
}

// What was found in one place, before it is judged.
export interface Seen {
  id: string;
  name: string;
  version: string | null;
  projects: boolean; // it has projects to index (not the image)
  index?: CodeIndexHealth | null | undefined; // undefined: its Accounts app did not answer; null: one from before the report
  down?: string; // why nothing could be asked there
  lag?: string; // why its program may be another version (it runs an older image)
  refused?: string; // why its program can't keep its settings (the host agent's cache folder)
  fixBinary: string; // what puts the pinned program there
}

export const RETRY_S = 10;
export const PROGRAM = 'codebase-memory-mcp';
export const SUMMARY_PATH = '/api/summary';

// The Accounts app's summary as JSON; null when it is not JSON.
export function parseSummary(out: string): unknown {
  try {
    return JSON.parse(out) as unknown;
  } catch {
    return null;
  }
}

// The command that asks a summary of an Accounts app over curl; the key goes in on stdin (-H @-), never on a command line.
export function curlSummary(cmd: string[]): string[] {
  return [...cmd, '-fsS', '--max-time', '45', '-H', '@-'];
}

export const keyHeader = (key: string): string => `${KEY_HEADER}: ${key}\n`;

// The script the hub's container runs to ask the host agent's Accounts app (the key comes in on stdin).
export function hostSummaryScript(url: string): string {
  return (
    `const key = (await Bun.stdin.text()).trim();` +
    `const r = await fetch(${JSON.stringify(url)}, { headers: { ${JSON.stringify(KEY_HEADER)}: key }, signal: AbortSignal.timeout(45000) });` +
    `if (!r.ok) process.exit(1); process.stdout.write(await r.text());`
  );
}

// The code index in a summary: undefined when there is no summary, null when it is from before the report.
export function indexOf(got: unknown): CodeIndexHealth | null | undefined {
  if (!isObject(got)) return undefined;
  const parsed = CodeIndexHealth.safeParse(got['codeIndex']);
  return parsed.success ? parsed.data : null;
}

export function judge(s: Seen, pin: string, hub: string): Place {
  const runs = pins.names(s.version, pin);
  const at = (verdict: Verdict, problem = '', fix = ''): Place => ({
    id: s.id,
    name: s.name,
    version: s.version,
    runs,
    index: s.index ?? null,
    verdict,
    problem,
    fix,
  });
  if (s.down) return at('warn', `not checked: ${s.down}`, 'agentctl apply');
  const lag = s.lag ? ` (${s.lag})` : '';
  if (s.version === null) return at('bad', `no working ${PROGRAM} ${pin}${lag}`, s.fixBinary);
  if (!runs) return at('bad', `runs ${s.version.slice(0, 60)}, not ${PROGRAM} ${pin}${lag}`, s.fixBinary);
  if (s.refused) return at('bad', s.refused, s.fixBinary);
  if (!s.projects) return at('ok');
  if (s.index === undefined)
    return at('warn', 'its Accounts app did not answer about its code index', 'agentctl doctor');
  if (s.index === null) return at('warn', 'its Accounts app does not report its code index yet', 'agentctl update');
  if (!s.index.on) return at('off');
  if (s.index.paused) return at('bad', `its code index is paused: ${s.index.paused}`, s.fixBinary);
  if (s.index.notIndexed) {
    // which and why are on its Sign-ins page
    return at(
      'warn',
      `${plural(s.index.notIndexed, 'project')} not indexed (its build failed or ran out of memory)`,
      hub,
    );
  }
  return at('ok');
}

export interface Report {
  tone: Tone;
  result: string; // the update's line: "3/3 environments · 7 projects indexed, 1 building"
  notes: string[]; // a line per place that isn't ok
  next: NextStep[]; // what fixes each
}

export function report(places: Place[]): Report {
  const good = places.filter((p) => p.runs && p.verdict !== 'bad').length;
  const on = places.flatMap((p) => (p.index?.on ? [p.index] : []));
  const sum = (f: (i: CodeIndexHealth) => number): number => on.reduce((n, i) => n + f(i), 0);
  const [projects, indexed, building, notIndexed] = [
    sum((i) => i.projects),
    sum((i) => i.indexed),
    sum((i) => i.building + i.queued),
    sum((i) => i.notIndexed),
  ];
  const off = places.filter((p) => p.verdict === 'off').length;
  const counts = [
    projects ? `${plural(indexed, 'project')} indexed` : 'no projects yet',
    ...(building ? [`${building} building`] : []),
    ...(notIndexed ? [`${notIndexed} not indexed`] : []),
    ...(off ? [`${off} off`] : []),
  ];
  const result = `${good}/${places.length} environments · ${counts.join(', ')}`;
  const shown = places.filter((p) => p.verdict === 'bad' || p.verdict === 'warn');
  const tone: Tone = shown.some((p) => p.verdict === 'bad') ? 'bad' : shown.length ? 'warn' : 'ok';
  return {
    tone,
    result,
    notes: shown.map((p) => `${p.name}: ${p.problem}`),
    next: shown.map((p) => ({ what: `code index, ${p.name}: ${p.problem}`, run: p.fix })),
  };
}

// doctor: the check of a place with its fix.
export function placeCheck(p: Place, pin: string): { ok: boolean; message: string } {
  const i = p.index;
  const counts = i?.on
    ? ` · ${plural(i.indexed, 'project')} indexed of ${i.projects}${i.building + i.queued ? `, ${i.building + i.queued} building` : ''}`
    : '';
  const message =
    p.verdict === 'ok'
      ? `code index: ${p.name} runs ${PROGRAM} ${pin}${counts}`
      : p.verdict === 'off'
        ? `code index: ${p.name} runs ${PROGRAM} ${pin}; its code index is turned off`
        : `code index: ${p.name}: ${p.problem}`;
  return { ok: p.verdict === 'ok' || p.verdict === 'off', message };
}
