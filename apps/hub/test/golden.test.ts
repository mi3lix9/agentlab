// Every list screen and the companion pages, for each kind of viewer, against what the Python hub answered over the
// same example data (fixtures/python/golden_screens.json, taken from hub/tests): the web app reads these shapes.
import { seesCompanion } from '@agentlab/scope';
import { beforeAll, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { companionCases, companionPage } from '../src/screens/companion.ts';
import { agent, agents, nav, overview } from '../src/screens/home.ts';
import { AGENTS, COMPANION, NOW, OTHER, PYTHON } from './fixtures.ts';
import { testHub, viewAs, type TestHub } from './harness.ts';

const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)?$/;
// fields added after the golden was taken, by where they sit: each pull's outcome, each case's open and needsYou, the
// disk conversions (anywhere), a people setting's app_of
const ADDED: Record<string, string> = {
  outcome: '.pulls.items',
  app_of: '.settings',
  open: '.cases',
  needsYou: '.cases',
  converts: '',
  convert: '',
};

// Where the TS hub answers differently on purpose, each with why (a path pattern over '<viewer>.<screen>...').
export const EXPECTED: [RegExp, string][] = [
  [/^\.(local|admin@example\.com)\.nav\.system: /, "the admin's Cleanup page, which the Python hub didn't have"],
  [/^\.sara@example\.com\.nav\.system: /, "everyone's Jobs page, which the Python hub didn't have"],
  [
    /^\.(local|[\w.]+@example\.com)\.agent\.[\w-]+\.public: \[\] != "<missing>"$/,
    "an agent's public URLs ([public]), new",
  ],
];

function relative(value: unknown, at = ''): unknown {
  if (Array.isArray(value)) return value.map((v) => relative(v, at));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const where = ADDED[k];
      if (where !== undefined && at.endsWith(where)) continue;
      out[k] = relative(v, `${at}.${k}`);
    }
    return out;
  }
  let v = value;
  if (typeof v === 'string' && ISO.test(v)) v = Date.parse(v) / 1000;
  if (typeof v === 'number' && Math.abs(v - NOW) < 2e6) {
    const whole = v === Math.trunc(v); // read from a time with whole seconds
    const off = whole ? v - Math.trunc(NOW) : Math.round(v - NOW);
    return `NOW${off >= 0 ? '+' : ''}${off.toFixed(0)}`;
  }
  return v;
}

function* differences(now: unknown, was: unknown, at = ''): Generator<string> {
  const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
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

beforeAll(async () => {
  t = testHub();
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
    for (const [k, f] of Object.entries(views)) out[k] = relative(JSON.parse(JSON.stringify(await f())));
    screens[who || 'local'] = out;
  }
});

test('the screens answer what the Python hub did, but for the differences listed with their reason', () => {
  const golden = JSON.parse(readFileSync(join(PYTHON, 'golden_screens.json'), 'utf8')) as unknown;
  const left = [...differences(screens, golden)].filter((d) => !EXPECTED.some(([re]) => re.test(d)));
  expect(left).toEqual([]);
});
