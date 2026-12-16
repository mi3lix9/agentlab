// The hooks client: a companion's hooks are asked only for what it serves at HOOKS_VERSION; one that is slow, throws,
// answers another version or breaks the contract counts as not there (null: the default decides).
import { expect, test } from 'bun:test';
import { HOOKS_VERSION } from '@agentlab/core/channels';
import { logger } from '@agentlab/platform/log';
import { HttpHooks } from '#backend/src/features/channels/utils/hooks.ts';

const BASE = 'http://leafy:8790';
const ASK = { hook: 'render', channel: 'home-slack', conversation: 'D1', md: '**hi**' } as const;

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

// A companion serving `served` hooks at `version`, answering asks with `answer` (after `delayMs`).
function companion(opts: { version?: number; served?: string[]; answer?: () => Response; delayMs?: number }) {
  const calls: string[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(url instanceof Request ? url.url : url.toString()).pathname;
    calls.push(path);
    if (path === '/channel-hooks')
      return json({ version: opts.version ?? HOOKS_VERSION, hooks: opts.served ?? ['render'] });
    if (opts.delayMs) {
      // as fetch does: the request's signal ends the wait
      const { signal } = init ?? {};
      await new Promise((done, reject) => {
        const timer = setTimeout(done, opts.delayMs);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new Error('aborted'));
        });
      });
    }
    return (opts.answer ?? (() => json({ hook: 'render', text: 'hi!' })))();
  }) as typeof fetch;
  return {
    calls,
    hooks: new HttpHooks(
      logger('test', () => {}),
      { fetch: fetcher, timeoutMs: 100 },
    ),
  };
}

test('a hook it serves is asked, and its answer used', async () => {
  const { hooks, calls } = companion({});
  expect(await hooks.ask(BASE, ASK)).toEqual({ hook: 'render', text: 'hi!' });
  expect(await hooks.ask(BASE, ASK)).not.toBeNull();
  expect(calls.filter((c) => c === '/channel-hooks')).toHaveLength(1); // its list is kept a while
});

test('no hooks URL, or a hook it does not serve: never asked', async () => {
  const { hooks, calls } = companion({ served: ['route'] });
  expect(await hooks.ask(null, ASK)).toBeNull();
  expect(await hooks.ask(BASE, ASK)).toBeNull();
  expect(calls).not.toContain('/channel-hooks/ask');
});

test('hooks for another version are not asked', async () => {
  const { hooks, calls } = companion({ version: HOOKS_VERSION + 1 });
  expect(await hooks.ask(BASE, ASK)).toBeNull();
  expect(calls).not.toContain('/channel-hooks/ask');
});

test('a slow hook times out', async () => {
  const { hooks } = companion({ delayMs: 500 });
  const started = Date.now();
  expect(await hooks.ask(BASE, ASK)).toBeNull();
  expect(Date.now() - started).toBeLessThan(450);
});

test('a hook that fails or breaks the contract counts as not there', async () => {
  for (const answer of [
    () => json({ error: 'boom' }, 500),
    () => json({ hook: 'render', text: 42 }),
    () => json({ hook: 'route', companion: 'sage' }),
    () => new Response('not json'),
  ]) {
    const { hooks } = companion({ answer });
    expect(await hooks.ask(BASE, ASK)).toBeNull();
  }
});

test('an unreachable companion counts as serving nothing', async () => {
  const hooks = new HttpHooks(
    logger('test', () => {}),
    {
      fetch: (() => Promise.reject(new Error('ECONNREFUSED'))) as unknown as typeof fetch,
    },
  );
  expect(await hooks.ask(BASE, ASK)).toBeNull();
});
