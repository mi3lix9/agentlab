// One agent's link as the service holds it: its WebSocket, dialled from here (an agent may not open connections to
// shared services) and driven by the link machine; its calls go through the live client.
import type { Client } from '@agentlab/core';
import { KEY_HEADER, LINK_PATH, REFUSED, toAgent, toDocket } from '@agentlab/core/docket-link';
import { toAgentSteer } from '@agentlab/core/docket-steer';
import { peer, type Channel, type Handlers } from '@agentlab/platform/rpc/link';
import type { ClusterJson } from '@agentlab/platform/cluster';
import type { Logger } from '@agentlab/platform/log';
import { Context, Effect, Layer } from 'effect';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createActor } from 'xstate';
import { Runner } from '@/core/runner.ts';
import { linkMachine } from './machine.ts';

// What an agent serves on the link: the calls of docket-link.ts and the owner's steer of a running issue.
export const AGENT_CALLS = { ...toAgent, ...toAgentSteer };
export type AgentClient = Client<typeof AGENT_CALLS>;

export interface LinkOptions {
  secrets: string; // the service's secrets folder: links/<agent>.key
  url?: (agent: ClusterJson['agents'][number]) => string;
  onLive?: (agent: string) => void;
  timeoutMs?: number;
}

// What a link needs of the service: its log, its options, and what it serves the agent.
export interface LinkDeps {
  log: Logger;
  opts: LinkOptions;
  serve: (agent: string) => Handlers<typeof toDocket>;
}

// One agent's dialled link.
export interface Dial {
  // the live link's client; undefined while it is not live
  readonly client: AgentClient | undefined;
  readonly state: string;
  stop(): void;
}

const KEY_CHECK_MS = 30_000; // a refused link looks for a new key this often

// A file's size and time as one string, so a changed key file is seen; '' when there is none.
const stampOf = (path: string) =>
  Effect.sync(() => {
    try {
      const st = statSync(path);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return '';
    }
  });

export class AgentLinkDialClient extends Context.Service<
  AgentLinkDialClient,
  { readonly dial: (deps: LinkDeps, agent: ClusterJson['agents'][number]) => Dial }
>()('agentlab/agent-link/AgentLinkDialClient', {
  make: Effect.gen(function* make() {
    const run = yield* Runner;
    function dial(deps: LinkDeps, agent: ClusterJson['agents'][number]): Dial {
      const actor = createActor(linkMachine, { input: { agent: agent.id } });
      const keyPath = join(deps.opts.secrets, 'links', `${agent.id}.key`);
      let client: AgentClient | undefined;
      let socket: WebSocket | undefined;
      let keyStamp = '';
      let keyWatch: (() => void) | undefined;
      const stateOf = (): string => String(actor.getSnapshot().value);

      const connect = Effect.gen(function* connect() {
        keyStamp = yield* stampOf(keyPath);
        const key = yield* Effect.sync(() => {
          try {
            return readFileSync(keyPath, 'utf8').trim();
          } catch {
            return '';
          }
        });
        if (!key) {
          queueMicrotask(() => {
            actor.send({ type: 'refused', reason: 'no link key yet (agentctl apply writes it)' });
          });
          return;
        }
        const url = deps.opts.url?.(agent) ?? `ws://${agent.hostname}:8790${LINK_PATH}`;
        const ws = yield* Effect.sync(() => new WebSocket(url, { headers: { [KEY_HEADER]: key } }));
        socket = ws;
        const channel: Channel = {
          send: (text) => {
            ws.send(text);
          },
          onMessage: (fn) => {
            ws.addEventListener('message', (e: MessageEvent) => {
              fn(typeof e.data === 'string' ? e.data : Buffer.from(e.data as ArrayBuffer).toString('utf8'));
            });
          },
          onClose: (fn) => {
            ws.addEventListener('close', () => {
              fn();
            });
          },
        };
        ws.addEventListener('open', () => {
          actor.send({ type: 'opened' });
          const peerClient = peer(channel, toDocket, deps.serve(agent.id), AGENT_CALLS, {
            timeoutMs: deps.opts.timeoutMs ?? 120_000,
            onError: (path, error) => {
              deps.log.error(`link ${agent.id} ${path}:`, error);
            },
          });
          peerClient
            .hello({})
            .then((hello) => {
              if (hello.agent !== agent.id) {
                actor.send({ type: 'hello_wrong', reason: `it answered as ${hello.agent}` });
                ws.close();
                return;
              }
              client = peerClient;
              actor.send({ type: 'hello_ok' });
              deps.log.info(`link ${agent.id} is live`);
              deps.opts.onLive?.(agent.id);
            })
            .catch((error: unknown) => {
              actor.send({ type: 'closed', reason: `hello failed: ${String(error)}` });
              ws.close();
            });
        });
        ws.addEventListener('close', (e: CloseEvent) => {
          socket = undefined;
          client = undefined;
          if (e.code === REFUSED) actor.send({ type: 'refused', reason: 'the agent refused the link key' });
          else actor.send({ type: 'closed', reason: e.reason || `closed (${e.code})` });
        });
      });

      // A refused link is dialled again once its key file changes.
      const watchKey = (): Effect.Effect<void> =>
        Effect.gen(function* watching() {
          yield* Effect.sleep(KEY_CHECK_MS);
          if (stateOf() !== 'refused') return;
          if ((yield* stampOf(keyPath)) !== keyStamp) actor.send({ type: 'redial' });
          else yield* watchKey();
        });
      const stopWatching = (): void => {
        keyWatch?.();
        keyWatch = undefined;
      };

      actor.subscribe((snap) => {
        if (snap.value === 'connecting' && !socket) run.sync(connect);
        if (snap.value === 'refused') {
          stopWatching();
          keyWatch = run.fork(watchKey());
        }
      });
      actor.start();
      actor.send({ type: 'dial' });

      return {
        get client() {
          return client;
        },
        get state() {
          return stateOf();
        },
        stop: () => {
          stopWatching();
          actor.send({ type: 'stop' });
          socket?.close();
          actor.stop();
        },
      };
    }
    return { dial };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
