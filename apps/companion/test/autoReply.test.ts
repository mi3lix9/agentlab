// Auto-reply: where it starts, the provider -> adapter mapping, and the decide() call (model, key, thresholds, failures).
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './env.ts';
import {
  AUTO_REPLY_WAIT,
  DEFAULT_MODELS,
  adapterFor,
  ask,
  odds,
  provider,
  threshold,
  verdictOf,
} from '../src/autoReply.ts';
import { FEATURES, appList, defaultOf } from '../src/config.ts';

const KEYS = [
  'COMPANION_AUTO_REPLY_PROVIDER',
  'COMPANION_AUTO_REPLY_MODEL',
  'COMPANION_AUTO_REPLY_THRESHOLD',
  'COMPANION_AUTO_REPLY_KEY_FILE',
  'COMPANION_AUTO_REPLY_BASE_URL',
] as const;
const dir = mkdtempSync(join(tmpdir(), 'auto-reply-'));
const keyFile = join(dir, 'key');
writeFileSync(keyFile, ' secret-key\n');
let calls: [string, RequestInit][] = [];
const realFetch = globalThis.fetch;

interface Body {
  model: string;
  state: { latestMessage: { text: string } };
  questions: Record<string, { type: string }>;
}
const sent = (i: number): Body => JSON.parse(calls[i]?.[1].body as string) as Body;
const headers = (i: number): Record<string, string> => {
  const h = new Headers(calls[i]?.[1].headers);
  return Object.fromEntries(h.entries());
};

function fetching(reply: () => Promise<Response>): void {
  globalThis.fetch = ((url: string, init: RequestInit) => {
    calls.push([url, init]);
    return reply();
  }) as unknown as typeof fetch;
}

const noul = (n: unknown): unknown => ({ type: 'noul', noul: n });
const answering = (addressed: unknown, wanted: unknown): Promise<Response> =>
  Promise.resolve(
    Response.json({ model: 'm', answers: { addressed, wanted }, usage: { input_tokens: 1, output_tokens: 1 } }),
  );

async function verdict(addressed: unknown, wanted: unknown): Promise<ReturnType<typeof verdictOf>> {
  fetching(() => answering(addressed, wanted));
  const a = await ask({}, 'c 1');
  expect(a).not.toBeNull();
  return verdictOf(odds(a?.['addressed']), odds(a?.['wanted']), threshold());
}

beforeEach(() => {
  calls = [];
  process.env['COMPANION_AUTO_REPLY_KEY_FILE'] = keyFile;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of KEYS) delete process.env[k];
});

test('auto-reply starts on where cluster.toml lists the app; other fields keep their default', () => {
  expect(appList(' Slack, discord ,,')).toEqual(['slack', 'discord']);
  expect(appList(undefined)).toEqual([]);
  expect(defaultOf(FEATURES.AUTO_REPLY, 'slack', ['slack'])).toBe(true);
  expect(defaultOf(FEATURES.AUTO_REPLY, 'telegram', ['slack'])).toBe(false);
  expect(defaultOf(FEATURES.AUTO_REPLY, 'slack', [])).toBe(false);
  expect(defaultOf(FEATURES.TOPICS, 'telegram', ['telegram'])).toBe(true);
});

test('provider -> adapter and default model; unknown or empty is typesafe', () => {
  const names = (['typesafe', 'openrouter', 'openai', 'gemini', 'ollaya'] as const).map((p) => {
    const a = adapterFor(p, DEFAULT_MODELS[p], 'k');
    return [a.name, a.model];
  });
  expect(names).toEqual([
    ['typesafe', 'jev-latest'],
    ['openrouter', '~typesafe/jev-latest'],
    ['openai', 'gpt-6-luna'],
    ['gemini', 'gemini-decision-1'],
    ['ollaya', 'laya:latest'],
  ]);
  expect(provider()).toBe('typesafe');
  process.env['COMPANION_AUTO_REPLY_PROVIDER'] = ' OpenRouter ';
  expect(provider()).toBe('openrouter');
  process.env['COMPANION_AUTO_REPLY_PROVIDER'] = 'nonsense';
  expect(provider()).toBe('typesafe');
});

test('typesafe: default model, trimmed Bearer key, state and both boolean questions', async () => {
  fetching(() => answering(noul(0.9), noul(0.1)));
  const answers = await ask({ latestMessage: { from: 'Ali', text: 'fix it' } }, 'c 1');
  expect(odds(answers?.['addressed'])).toBeCloseTo(0.9);
  expect(odds(answers?.['wanted'])).toBeCloseTo(0.1);
  expect(calls[0]?.[0]).toBe('https://api.typesafe.ai/v1/systemone');
  expect(headers(0)['authorization']).toBe('Bearer secret-key');
  expect(sent(0).model).toBe('jev-latest');
  expect(sent(0).state.latestMessage.text).toBe('fix it');
  expect(Object.keys(sent(0).questions)).toEqual(['addressed', 'wanted']);
  expect(sent(0).questions['addressed']?.type).toBe('noul');
});

test('COMPANION_AUTO_REPLY_MODEL overrides, empty means the provider default; BASE_URL moves the host', async () => {
  fetching(() => answering(noul(0.5), noul(0.5)));
  process.env['COMPANION_AUTO_REPLY_MODEL'] = 'custom/model';
  await ask({}, 'c 1');
  expect(sent(0).model).toBe('custom/model');
  process.env['COMPANION_AUTO_REPLY_MODEL'] = '';
  process.env['COMPANION_AUTO_REPLY_BASE_URL'] = 'https://proxy.example';
  await ask({}, 'c 1');
  expect(sent(1).model).toBe('jev-latest');
  expect(calls[1]?.[0].startsWith('https://proxy.example/')).toBe(true);
});

test('ollaya needs no key and talks to the local server by default', async () => {
  process.env['COMPANION_AUTO_REPLY_PROVIDER'] = 'ollaya';
  process.env['COMPANION_AUTO_REPLY_KEY_FILE'] = join(dir, 'missing');
  fetching(() => answering(noul(0.7), noul(0.1)));
  const answers = await ask({}, 'c 1');
  expect(odds(answers?.['addressed'])).toBeCloseTo(0.7);
  expect(calls[0]?.[0]).toBe('http://127.0.0.1:11435/v1/systemone');
  expect(sent(0).model).toBe('laya:latest');
  process.env['COMPANION_AUTO_REPLY_BASE_URL'] = 'http://box:9';
  await ask({}, 'c 1');
  expect(calls[1]?.[0].startsWith('http://box:9/')).toBe(true);
});

test('thresholds: addressed asks, only wanted chimes, both low is quiet, the threshold itself counts', async () => {
  expect(await verdict(noul(0.82), noul(0.1))).toEqual({ act: 'ask', why: 'addressed 0.82' });
  expect(await verdict(noul(0.82), noul(0.9))).toEqual({ act: 'ask', why: 'addressed 0.82' });
  expect(await verdict(noul(0.2), noul(0.71))).toEqual({ act: 'chime', why: 'useful 0.71' });
  expect(await verdict(noul(0.2), noul(0.3))).toBeNull();
  expect((await verdict(noul(0.6), noul(0)))?.act).toBe('ask');
  expect(await verdict(noul(0.59), noul(0.59))).toBeNull();
  process.env['COMPANION_AUTO_REPLY_THRESHOLD'] = '0.9';
  expect(await verdict(noul(0.8), noul(0.8))).toBeNull();
  process.env['COMPANION_AUTO_REPLY_THRESHOLD'] = '7';
  expect(threshold()).toBe(1);
  process.env['COMPANION_AUTO_REPLY_THRESHOLD'] = 'abc';
  expect(threshold()).toBe(0.6);
  delete process.env['COMPANION_AUTO_REPLY_THRESHOLD'];
  expect(threshold()).toBe(0.6);
});

test('odds: only a probability in 0..1 counts', () => {
  expect(odds({ probability: 0.4 })).toBe(0.4);
  expect([odds({ probability: 1.2 }), odds({ probability: '0.8' }), odds(undefined), odds(null)]).toEqual([0, 0, 0, 0]);
});

test('quiet failures: HTTP 401, malformed answers, network error, missing key (no request)', async () => {
  fetching(() => Promise.resolve(new Response('no', { status: 401 })));
  expect(await ask({}, 'c 1')).toBeNull();
  fetching(() => Promise.resolve(Response.json({ detail: 'x' })));
  expect(await ask({}, 'c 1')).toBeNull();
  fetching(() => Promise.reject(new Error('unreachable')));
  expect(await ask({}, 'c 1')).toBeNull();
  calls = [];
  process.env['COMPANION_AUTO_REPLY_KEY_FILE'] = join(dir, 'missing');
  expect(await ask({}, 'c 1')).toBeNull();
  expect(calls).toEqual([]);
});

test('the model gets AUTO_REPLY_WAIT seconds, then silence', async () => {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number) =>
    real(fn, ms === AUTO_REPLY_WAIT * 1000 ? 5 : ms)) as unknown as typeof setTimeout;
  globalThis.fetch = ((_url: string, init: RequestInit) =>
    new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        reject(new DOMException('aborted', 'AbortError'));
      });
    })) as unknown as typeof fetch;
  try {
    expect(await ask({}, 'c 1')).toBeNull();
  } finally {
    globalThis.setTimeout = real;
  }
});
