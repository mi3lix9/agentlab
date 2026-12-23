// The pool of connectors against fake ones in this process (SDK in-memory transports, no child to start): connecting,
// listing and calling, reconnecting after a close, and what a sign-in prompt on stderr or a silent server comes out as.
import { afterEach, describe, expect, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { Effect } from 'effect';
import { ConnectorsMcpClient } from '#backend/src/features/connectors/mcp.client.ts';
import {
  TIMES,
  type Mcp,
  type McpError,
  type Opener,
  type Spec,
} from '#backend/src/features/connectors/utils/mcp-pool.ts';

const client = Effect.runSync(Effect.service(ConnectorsMcpClient).pipe(Effect.provide(ConnectorsMcpClient.layer)));

const SPEC: Spec = { command: ['unused'], env: {} };

interface Fake {
  opened: number;
  servers: McpServer[];
  stderr: string; // written to each new connector's stderr
  silent: boolean; // the connector never answers
  hangsUp: boolean; // it closes the connection in the middle of a call
}

// An opener whose transport is a connector in this process, behaving as `fake` says when it is opened.
function connector(fake: Fake): Opener {
  return () => {
    fake.opened++;
    const [client, server] = InMemoryTransport.createLinkedPair();
    const stderr = new PassThrough();
    if (fake.stderr) stderr.write(fake.stderr);
    if (!fake.silent) {
      const s = new McpServer({ name: 'fake', version: '1' });
      s.registerTool(
        'query_logs',
        { inputSchema: { query: z.string().optional() }, annotations: { readOnlyHint: true } },
        async () => {
          if (fake.hangsUp) await s.close();
          return { content: [{ type: 'text' as const, text: 'ran query_logs' }] };
        },
      );
      fake.servers.push(s);
      void s.connect(server);
    }
    return Object.assign(client, { stderr });
  };
}

const fresh = (): Fake => ({ opened: 0, servers: [], stderr: '', silent: false, hangsUp: false });

const pools: Mcp[] = [];
const connectMs = TIMES.connectMs;
const idleMs = TIMES.idleMs;

function poolOf(fake: Fake, specFor: (server: string) => Spec | 'not_signed_in' | undefined = () => SPEC): Mcp {
  const pool = client.pool(specFor, connector(fake));
  pools.push(pool);
  return pool;
}

afterEach(async () => {
  TIMES.connectMs = connectMs;
  TIMES.idleMs = idleMs;
  await Promise.all(pools.splice(0).map((p) => p.close()));
});

const failure = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: unknown) => e as McpError,
  );

describe('the pool of connectors', () => {
  test('lists a connector’s tools and calls one on the same connection', async () => {
    const fake = fresh();
    const pool = poolOf(fake);
    const tools = await pool.tools('logs');
    const answer = await pool.call('logs', 'query_logs', { query: 'x' });
    expect([tools.map((t) => t.name), answer.content, fake.opened]).toEqual([
      ['query_logs'],
      [{ type: 'text', text: 'ran query_logs' }],
      1,
    ]);
  });

  test('two asks at once share one connection; close shuts it, and the next ask connects again', async () => {
    const fake = fresh();
    const pool = poolOf(fake);
    await Promise.all([pool.tools('logs'), pool.tools('logs')]);
    expect(fake.opened).toBe(1);
    await pool.close();
    await pool.tools('logs');
    expect(fake.opened).toBe(2);
  });

  test('a connector that closes on its own is forgotten: the next ask connects again', async () => {
    const fake = fresh();
    const pool = poolOf(fake);
    await pool.tools('logs');
    await fake.servers[0]?.close();
    await pool.tools('logs');
    expect(fake.opened).toBe(2);
  });

  test('a connector that hangs up in the middle of a call is down, dropped so the next ask connects again', async () => {
    const fake = fresh();
    const pool = poolOf(fake);
    await pool.tools('logs');
    fake.hangsUp = true;
    const error = await failure(pool.call('logs', 'query_logs', {}));
    fake.hangsUp = false;
    await pool.tools('logs');
    expect([error?.kind, error?.message.includes('logs did not answer'), fake.opened]).toEqual(['down', true, 2]);
  });

  test('a connector that asks for a sign-in on stderr is an auth error, never a hang', async () => {
    TIMES.connectMs = 50;
    const fake = Object.assign(fresh(), {
      silent: true,
      stderr: 'Please authorize this client by visiting: https://auth.example.com/authorize?x\n',
    });
    const error = await failure(poolOf(fake).tools('logs'));
    expect([error?.kind, error?.message]).toEqual([
      'auth',
      'logs needs a new sign-in: Please authorize this client by visiting: https://auth.example.com/authorize?x',
    ]);
  });

  test('a connector that stays silent is down, with the last of its stderr', async () => {
    TIMES.connectMs = 50;
    const fake = Object.assign(fresh(), { silent: true, stderr: 'starting up\n' });
    const error = await failure(poolOf(fake).tools('logs'));
    expect([error?.kind, error?.message.includes('no answer in'), error?.message.includes('starting up')]).toEqual([
      'down',
      true,
      true,
    ]);
  });

  test('an idle connector is closed, unless its last call asked to keep it open (a short-lived token’s renewals)', async () => {
    TIMES.idleMs = 20;
    const idle = fresh();
    const kept = fresh();
    const plain = poolOf(idle);
    const keeping = poolOf(kept);
    await plain.tools('logs');
    await keeping.tools('logs', 60_000);
    await new Promise((done) => setTimeout(done, 120));
    await plain.tools('logs');
    await keeping.tools('logs');
    expect([idle.opened, kept.opened]).toEqual([2, 1]);
  });

  test('a server that is not a connector, or not signed in, is said so without opening anything', async () => {
    const fake = fresh();
    const pool = poolOf(fake, (server) => (server === 'logs' ? 'not_signed_in' : undefined));
    const [signedOut, unknown] = await Promise.all([failure(pool.tools('logs')), failure(pool.tools('other'))]);
    expect([signedOut?.kind, unknown?.kind, fake.opened]).toEqual(['auth', 'not_connected', 0]);
  });
});
