// Every list screen and the companion pages, for each kind of viewer, against what the Python hub answered over the
// same example data (fixtures/python/golden_screens.json, taken from hub/tests): the web app reads these shapes.
import { Nav, Overview } from '@agentlab/core/hub';
import { AgentPage, Agents } from '@agentlab/core/hub-agents';
import { CasePage, Companion } from '@agentlab/core/hub-companions';
import { seesCompanion } from '@agentlab/platform/auth';
import { beforeAll, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { companionCases, companionPage } from '#backend/src/features/companions/utils/screens.ts';
import { agent, agents } from '#backend/src/features/agents/index.ts';
import { nav, overview } from '#backend/src/features/overview/index.ts';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { AGENTS, COMPANION, NOW, OTHER, PYTHON } from '#tests/backend/support/hub/fixtures.ts';
import { testHub, viewAs, type TestHub } from '#tests/backend/support/hub/harness.ts';

const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)?$/;
// fields added after the golden was taken, by where they sit: each pull's outcome, each case's open and needsYou, each
// task's needs_you, the disk conversions (anywhere), a people setting's app_of
const ADDED: Record<string, readonly string[]> = {
  outcome: ['.pulls.items'],
  app_of: ['.settings'],
  open: ['.cases'],
  needsYou: ['.cases'],
  needs_you: ['.cases', '.tasks'],
  did: ['.cases', '.tasks'],
  converts: [''],
  convert: [''],
};

// Where the TS hub answers differently on purpose, each with why (a path pattern over '<viewer>.<screen>...').
export const EXPECTED: [RegExp, string][] = [
  [/^\.(local|admin@example\.com)\.nav\.system: /, "the admin's Cleanup page, which the Python hub didn't have"],
  [/^\.sara@example\.com\.nav\.system: /, "everyone's Jobs page, which the Python hub didn't have"],
  [/\.companion\.[a-z]+\.listensOn: .* != "<missing>"/, "a companion's channels, which the Python hub didn't have"],
  [
    /\.(companion\.[a-z]+|agent\.[a-z]+\.companions\[\d+\])\.apps\[\d+\]\.state: "unconfigured" != "needs_setup"/,
    "a chat app's connection in the channels service's one vocabulary (not set up, no longer needs_setup)",
  ],
  [/\.review\.plan: .* != "<missing>"/, "a review's sized plan (models and lanes), which the Python hub didn't have"],
  [/\.companion\.[a-z]+\.settings: /, "a companion's Reviews switch, which the Python hub didn't have"],
  [/\.nav\.channels: true != "<missing>"/, "the Channels page, which the Python hub didn't have"],
  [
    /\.(tasks|cases)\[\d+\]\.capabilities: /,
    "what each conversation can be asked to do, which the Python hub didn't have",
  ],
  [/\.(tasks|cases)\[\d+\]\.view: /, "each conversation's kind and phase, which the Python hub didn't have"],
  [
    /\.companion\.[a-z]+\.((delivered|sentThisWeek): "<missing>"|sentCount: \d+) != /,
    'the messages sent are a page of their own (/sent); the companion page has only how many',
  ],
  [
    /\.companion\.[a-z]+\.tasks: \[/,
    'the companion page has the open tasks only, which it lists; the rest are the history (/tasks) and their own pages',
  ],
  [
    /\.(companion\.[a-z]+\.events|overview\.activity)(\[\d+\])?[.:]/,
    "the activity feed is the messages table's rows next to the events (a reminder, the digest, a message that went or did not), each with where it went and its text, where the Python hub had one 'sent' event each",
  ],
  [
    /\.(companion\.[a-z]+\.needsYou|overview\.tiles\.companions\.waiting|nav\.attention|companions\[\d+\]\.waiting): \d+ != \d+/,
    "what waits on the owner is conversations' needsYou (also a stalled, failed-lately or unsent conversation), not only the tasks in status waiting",
  ],
  [
    /\.(companion\.[a-z]+\.tasks|cases\.[a-z]+\.(all|open|you)\.cases)\[\d+\]\.app: "\w+" != "<missing>"/,
    "the chat app a task started on, which the Python hub didn't send (messages to people on other apps show it)",
  ],
  [
    /\.overview\.needs\[\d+\]\.(actions|count|decisions(\[\d+\])?(\.\w+)?|detail|since|title|who): /,
    "Needs you lists each conversation that needs the owner (conversations' needsYou: also one that waits by its phase, a stalled or a failed one) with its decisions under it, where the Python hub listed the tasks in status waiting, so its rows differ",
  ],
  [
    /\.overview\.needs\[\d+\]\.(key|badge|actor|ref|dismiss|notice):.* != "<missing>"/,
    "a Needs-you row's who, what and where, as Linear's inbox shows them, which the Python hub didn't send",
  ],
  [
    /: "\/api\/agents\/[\w-]+\/t3" != "https:\/\/agents\.example\.com\/_agentlab\/view\//,
    "your own agent's chat opens through the hub's sign-in redirect, which pairs the browser on the way",
  ],
];

function relative(value: unknown, at = ''): unknown {
  if (Array.isArray(value)) return value.map((v) => relative(v, at));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const where = ADDED[k];
      if (where?.some((w) => at.endsWith(w))) continue;
      out[k] = relative(v, `${at}.${k}`);
    }
    return out;
  }
  let v = value;
  if (typeof v === 'string' && ISO.test(v)) v = Date.parse(v) / 1000;
  if (typeof v === 'number' && Math.abs(v / SECOND_MS - NOW) < 2e6) v /= SECOND_MS; // the golden counts seconds
  if (typeof v === 'number' && Math.abs(v - NOW) < 2e6) {
    const whole = v === Math.trunc(v); // read from a time with whole seconds
    const off = whole ? v - Math.trunc(NOW) : Math.round(v - NOW);
    return `NOW${off >= 0 ? '+' : ''}${off.toFixed(0)}`;
  }
  return v;
}

function* differences(now: unknown, was: unknown, at = ''): Generator<string> {
  const isObj = (x: unknown): x is Record<string, unknown> => Boolean(x) && typeof x === 'object' && !Array.isArray(x);
  if (isObj(now) && isObj(was)) {
    for (const k of [...new Set([...Object.keys(now), ...Object.keys(was)])].sort()) {
      yield* differences(k in now ? now[k] : '<missing>', k in was ? was[k] : '<missing>', `${at}.${k}`);
    }
  } else if (Array.isArray(now) && Array.isArray(was) && now.length === was.length) {
    for (let i = 0; i < now.length; i++) yield* differences(now[i], was[i], `${at}[${i}]`);
  } else if (JSON.stringify(now) !== JSON.stringify(was)) {
    yield `${at}: ${String(JSON.stringify(now)).slice(0, 120)} != ${String(JSON.stringify(was)).slice(0, 120)}`;
  }
}

let t: TestHub;
const screens: Record<string, Record<string, unknown>> = {};
const answers: [string, unknown][] = []; // '<viewer>.<screen>' and what it sent

beforeAll(async () => {
  t = testHub();
  await t.hub.settings.refreshStates(); // the channels service's word on the Slack channel
  t.up.watches = {}; // PR watches came after the Python hub, so its needs had none
  delete t.up.usage.budget; // so did the disk budget, which Needs you leads with once it is past 80%
  for (const who of ['', 'admin@example.com', 'sara@example.com']) {
    const v = viewAs(t, who);
    const views: Record<string, () => unknown> = {
      nav: () => nav(v),
      overview: () => overview(v),
      agents: () => agents(v),
    };
    for (const a of AGENTS) views[`agent.${a}`] = () => agent(v, a);
    for (const c of [COMPANION, OTHER]) {
      if (!seesCompanion(v.ctx.cluster, v.ctx.viewer, c)) continue;
      views[`companion.${c}`] = () => companionPage(v, c);
      for (const show of ['you', 'open', 'all']) views[`cases.${c}.${show}`] = () => companionCases(v, c, show, 25);
    }
    const out: Record<string, unknown> = {};
    for (const [k, f] of Object.entries(views)) {
      const sent = JSON.parse(JSON.stringify(await f())) as unknown;
      answers.push([`${who || 'local'}.${k}`, sent]);
      out[k] = relative(sent);
    }
    screens[who || 'local'] = out;
  }
});

// Each screen as the web app reads it: its contract's schema, by the screen's name.
const CONTRACTS: [RegExp, z.ZodType][] = [
  [/\.nav$/, Nav],
  [/\.overview$/, Overview],
  [/\.agents$/, Agents],
  [/\.agent\./, AgentPage],
  [/\.companion\./, Companion],
  [/\.cases\./, CasePage],
];

test("every screen answers in its contract's shapes, for each kind of viewer", () => {
  const broken = answers.flatMap(([name, sent]) => {
    const schema = CONTRACTS.find(([re]) => re.test(name))?.[1];
    if (!schema) return [`${name}: no contract`];
    const read = schema.safeParse(sent);
    return read.success ? [] : [`${name}: ${z.prettifyError(read.error)}`];
  });
  expect(broken).toEqual([]);
});

test('the screens answer what the Python hub did, but for the differences listed with their reason', () => {
  const golden = JSON.parse(readFileSync(join(PYTHON, 'golden_screens.json'), 'utf8')) as unknown;
  const left = [...differences(screens, golden)].filter((d) => !EXPECTED.some(([re]) => re.test(d)));
  expect(left).toEqual([]);
});
