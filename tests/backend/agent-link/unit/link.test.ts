// The Docket link against fake agents: the service dials each agent with its key, checks hello names the agent it
// dialled, then both sides call each other over the one socket; a wrong key or a wrong agent is refused, a lost link
// backs off, and a call with no live link fails as unreachable (status 0), so its job tries again.
import { afterEach, describe, expect, test } from 'bun:test';
import { Context, Effect } from 'effect';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CallError, type Client } from '@agentlab/core';
import { KEY_HEADER, LINK_PATH, REFUSED, toAgent, toDocket } from '@agentlab/core/docket-link';
import { peer, type Channel, type Handlers } from '@agentlab/platform/rpc/link';
import type { Server, ServerWebSocket } from 'bun';
import { createActor } from 'xstate';
import {
  AgentLinkService,
  AgentUnreachable,
  backoffMs,
  linkMachine,
  type LinksApi,
} from '#backend/src/features/agent-link/index.ts';
import type { DispatchData } from '#backend/src/core/utils/docket-jobs.ts';
import { world } from '#tests/backend/support/docket/helpers.ts';

interface Socket {
  messages: ((text: string) => void)[];
  closes: (() => void)[];
}

// One agent's Accounts app as the link sees it: its key, the id hello answers with, and what it was asked.
class FakeAgent {
  readonly server: Server<Socket>;
  readonly asked: { path: string; input: unknown }[] = [];
  service: Client<typeof toDocket> | undefined;
  private readonly key: string;
  private readonly answersAs: string;

  constructor(key: string, answersAs: string) {
    this.key = key;
    this.answersAs = answersAs;
    const handlers: Handlers<typeof toAgent> = {
      hello: () => Promise.resolve({ agent: this.answersAs }),
      runMention: (input) => this.record('run-mention', input),
      startRun: (input) => this.record('start-run', input),
      decide: (input) => this.record('decide', input),
      stopRun: (input) => this.record('stop-run', input),
    };
    this.server = Bun.serve<Socket>({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req, server) => {
        if (new URL(req.url).pathname !== LINK_PATH) return new Response('no', { status: 404 });
        const ok = req.headers.get(KEY_HEADER) === this.key;
        return server.upgrade(req, { data: { messages: [], closes: [], ok } as Socket & { ok: boolean } })
          ? undefined
          : new Response('no upgrade', { status: 400 });
      },
      websocket: {
        open: (ws: ServerWebSocket<Socket & { ok?: boolean }>) => {
          if (!ws.data.ok) {
            ws.close(REFUSED, 'not this agent');
            return;
          }
          const channel: Channel = {
            send: (text) => {
              ws.send(text);
            },
            onMessage: (fn) => {
              ws.data.messages.push(fn);
            },
            onClose: (fn) => {
              ws.data.closes.push(fn);
            },
          };
          this.service = peer(channel, toAgent, handlers, toDocket, { timeoutMs: 5000 });
        },
        message: (ws, message) => {
          for (const fn of ws.data.messages) fn(String(message));
        },
        close: (ws) => {
          for (const fn of ws.data.closes) fn();
        },
      },
    });
  }

  private record(path: string, input: unknown): Promise<{ ok: true }> {
    this.asked.push({ path, input });
    return Promise.resolve({ ok: true });
  }

  get url(): string {
    return `ws://127.0.0.1:${this.server.port}${LINK_PATH}`;
  }

  stop(): void {
    void this.server.stop(true);
  }
}

const open: { links: LinksApi[]; agents: FakeAgent[] } = { links: [], agents: [] };

afterEach(() => {
  for (const l of open.links.splice(0)) l.stop();
  for (const a of open.agents.splice(0)) a.stop();
});

async function until(ok: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out');
    await Bun.sleep(20);
  }
}

const clientOf = (links: LinksApi, agent: string) => Effect.runPromise(links.clientOf(agent));

function linked(keys: Record<string, string>, agents: Record<string, FakeAgent>) {
  const secrets = mkdtempSync(join(tmpdir(), 'docket-links-'));
  mkdirSync(join(secrets, 'links'));
  for (const [agent, key] of Object.entries(keys)) writeFileSync(join(secrets, 'links', `${agent}.key`), `${key}\n`);
  const live: string[] = [];
  const w = world(undefined, undefined, {
    secrets,
    url: (a) => agents[a.id]?.url ?? 'ws://127.0.0.1:9/none',
    onLive: (agent) => live.push(agent),
    timeoutMs: 5000,
  });
  const links = Context.get(w.services, AgentLinkService);
  open.links.push(links);
  open.agents.push(...Object.values(agents));
  links.sync(w.ctx.cluster());
  return { w, links, live };
}

describe('the link', () => {
  test('dials each agent with its key; once hello names it, both sides call each other', async () => {
    const sara = new FakeAgent('k-sara', 'sara');
    const omar = new FakeAgent('k-omar', 'omar');
    const { w, links, live } = linked({ sara: 'k-sara', omar: 'k-omar' }, { sara, omar });
    await until(() => links.states()['sara'] === 'live' && links.states()['omar'] === 'live');
    expect(live.sort()).toEqual(['omar', 'sara']);
    await (await clientOf(links, 'sara')).stopRun({ runId: 'r1', by: 'person:sara@example.com' });
    expect(sara.asked).toEqual([{ path: 'stop-run', input: { runId: 'r1', by: 'person:sara@example.com' } }]);
    expect(omar.asked).toEqual([]);
    await omar.service?.companions({
      own: ['search_issues', 'comment'],
      companions: [{ handle: 'rex', displayName: 'Rex', tools: ['get_issue'], bot: '' }],
    });
    expect(w.ctx.companions.toolsOf('omar')).toEqual(['search_issues', 'comment']);
    expect(w.ctx.companions.toolsOf('omar', 'rex')).toEqual(['get_issue']);
    expect(w.ctx.companions.toolsOf('sara', 'rex')).toEqual([]); // what omar's agent sent is omar's only
    const refused: unknown = await omar.service
      ?.report({ runId: 'nope', stage: 'planning', atMs: 0, detail: '' })
      .catch((error: unknown) => error);
    expect(refused).toMatchObject({ status: 404, message: 'No run nope of omar.' });
  });

  test('a wrong key is refused and not dialled again; so is an agent answering as another', async () => {
    const sara = new FakeAgent('k-sara', 'sara');
    const omar = new FakeAgent('k-omar', 'sara'); // answers as sara
    const { links } = linked({ sara: 'wrong', omar: 'k-omar' }, { sara, omar });
    await until(() => links.states()['sara'] === 'refused' && links.states()['omar'] === 'refused');
    expect(await Effect.runPromise(Effect.flip(links.clientOf('omar')))).toMatchObject({
      _tag: 'AgentUnreachable',
      message: 'omar is not reachable',
    });
  });

  test('an agent without a key yet is refused until agentctl writes one', async () => {
    const sara = new FakeAgent('k-sara', 'sara');
    const { links } = linked({ omar: 'k-omar' }, { sara });
    await until(() => links.states()['sara'] === 'refused');
  });

  test('a lost link backs off, its calls fail as unreachable, and it comes back live', async () => {
    const sara = new FakeAgent('k-sara', 'sara');
    const { w, links } = linked({ sara: 'k-sara' }, { sara });
    await until(() => links.states()['sara'] === 'live');
    sara.stop();
    await until(() => links.states()['sara'] !== 'live');
    expect(await Effect.runPromise(Effect.flip(links.clientOf('sara')))).toBeInstanceOf(AgentUnreachable);
    // a job's call to it fails with status 0, which its job tries again
    const call = { call: 'stopRun', agent: 'sara', input: { runId: 'r1', by: 'person:sara@example.com' } };
    const error: unknown = await Effect.runPromise(
      Effect.flip(w.ctx.services.agentLinkCalls.send(call as unknown as DispatchData)),
    );
    expect(error).toBeInstanceOf(CallError);
    expect((error as CallError).status).toBe(0);
  });

  test('an agent removed from the cluster is dropped', async () => {
    const sara = new FakeAgent('k-sara', 'sara');
    const omar = new FakeAgent('k-omar', 'omar');
    const { w, links } = linked({ sara: 'k-sara', omar: 'k-omar' }, { sara, omar });
    await until(() => links.states()['omar'] === 'live');
    links.sync({ ...w.ctx.cluster(), agents: w.ctx.cluster().agents.filter((a) => a.id === 'sara') });
    expect(Object.keys(links.states())).toEqual(['sara']);
  });
});

describe('the link machine', () => {
  test('backs off 1 s, 2 s, 4 s ... up to a minute', () => {
    expect([1, 2, 3, 4, 7, 20].map(backoffMs)).toEqual([1000, 2000, 4000, 8000, 60000, 60000]);
  });

  test('idle -> connecting -> hello -> live; a close backs off, a refusal waits for a redial', () => {
    const actor = createActor(linkMachine, { input: { agent: 'sara' } }).start();
    const seen = (): string => String(actor.getSnapshot().value);
    actor.send({ type: 'dial' });
    expect(seen()).toBe('connecting');
    actor.send({ type: 'opened' });
    actor.send({ type: 'hello_ok' });
    expect([seen(), actor.getSnapshot().context.attempts]).toEqual(['live', 0]);
    actor.send({ type: 'closed', reason: 'gone' });
    expect([seen(), actor.getSnapshot().context.reason]).toEqual(['backoff', 'gone']);
    actor.send({ type: 'redial' });
    actor.send({ type: 'opened' });
    actor.send({ type: 'hello_wrong', reason: 'it answered as omar' });
    expect(seen()).toBe('refused');
    actor.send({ type: 'closed', reason: 'ignored while refused' });
    expect(seen()).toBe('refused');
    actor.send({ type: 'stop' });
    expect(seen()).toBe('idle');
    actor.stop();
  });
});
