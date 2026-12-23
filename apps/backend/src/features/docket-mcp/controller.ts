// The local end of Docket's MCP server for the agent's chats. Claude Code and Codex start `docket-mcp` (stdio), which
// posts each message here on loopback with the agent's docket-mcp key and the chat's T3 thread. The chat speaks for
// the companion its thread is granted to (or for the agent); that goes along with the message over the Docket link,
// and the service offers and allows only that companion's tools (or the agent's own chats' set). The channels tools
// come the same way, to their own route, and are the agent's own chats' only.
import { THREAD_HEADER } from '@agentlab/core/mcp';
import { isRecord } from '@agentlab/platform/utils/json';
import { errorText } from '@agentlab/platform/utils/text';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { keyMatches } from '@/core/key.ts';
import type { Message } from '@/core/mcp-transport.ts';
import { Runner } from '@/core/runner.ts';
import type { DocketLink } from '@/features/agent-link/index.ts';
import type { ChatsService } from '@/features/chats/index.ts';
import { records as companions } from '@/features/companions/index.ts';
import { rpcError } from './utils/rpc-error.ts';

// What the relay asks of the chats: whom a thread speaks for.
export type Owners = Pick<Context.Service.Shape<typeof ChatsService>, 'speaksFor' | 'bridged'>;

// The channels tools' side: one message of a chat, the answer (null or undefined: none).
export interface ChannelsRelay {
  handle(thread: string, message: Message): Effect.Effect<Message | null | undefined>;
}

type Answer = Message | null | undefined;

export class DocketMcpController extends Context.Service<
  DocketMcpController,
  {
    readonly register: (
      app: FastifyInstance,
      owners: Owners,
      link: DocketLink,
      channels?: ChannelsRelay,
    ) => Effect.Effect<void>;
  }
>()('agentlab/docket-mcp/DocketMcpController', {
  make: Effect.gen(function* docketMcpController() {
    const ctx = yield* AgentCtx;
    const run = yield* Runner;

    // Who chat `thread` speaks for, as its companion's handle (undefined: the agent itself); null when the chat may not
    // be served (its companion was removed, has no record, or its grant is still being made).
    const speaker = (owners: Owners, thread: string) =>
      Effect.gen(function* speakerOf() {
        const granted = yield* owners.speaksFor(thread);
        if (granted === undefined) return null;
        if (granted === '') return (yield* owners.bridged(thread)) ? null : undefined;
        return companions.find(ctx, granted)?.handle ?? null;
      });

    // This agent's key and one message, or why not (answered already).
    const authed = (req: FastifyRequest, reply: FastifyReply): { msg: Message; thread: string } | undefined => {
      const auth = req.headers.authorization ?? '';
      if (!auth.startsWith('Bearer ') || !keyMatches(ctx.paths.docketMcpKey, auth.slice(7))) {
        void reply.code(401).send({ error: "not this agent's key" });
        return undefined;
      }
      const msg: unknown = req.body;
      if (!isRecord(msg)) {
        void reply.code(400).send({ error: 'one message at a time' });
        return undefined;
      }
      const header = req.headers[THREAD_HEADER];
      return { msg, thread: (typeof header === 'string' ? header : '').trim() };
    };

    const answer = (reply: FastifyReply, out: Answer): FastifyReply =>
      out === null || out === undefined ? reply.code(202).send() : reply.code(200).send(out);

    // A companion's chat gets the channels server with no tools: it starts (so the chat shows no failed server), lists
    // nothing, and any call is refused.
    const noChannels = (msg: Message): Answer => {
      const refused = "Channels are set up from your owner's own chats, not a companion's.";
      const id = msg['id'];
      if (id === undefined || id === null) return undefined;
      if (msg['method'] === 'initialize') {
        const params = isRecord(msg['params']) ? msg['params'] : {};
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params['protocolVersion'] ?? '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'channels', version: '1' },
            instructions: `${refused} No channels tools here.`,
          },
        };
      }
      if (msg['method'] === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: [] } };
      return rpcError(msg, refused);
    };

    // The channels tools are the agent's own chats' only: a companion never changes its owner's channels.
    const channelsOut = (owners: Owners, channels: ChannelsRelay | undefined, msg: Message, thread: string) =>
      Effect.gen(function* channelsCall() {
        if ((yield* speaker(owners, thread)) !== undefined) return noChannels(msg);
        if (!channels) return rpcError(msg, 'The channels tools are not running here.');
        return yield* channels.handle(thread, msg);
      });

    const docketOut = (owners: Owners, link: DocketLink, msg: Message, thread: string) =>
      Effect.gen(function* docketCall() {
        const who = yield* speaker(owners, thread);
        const client = link.client;
        if (who === null)
          return rpcError(msg, "This chat's companion is gone or still starting: it has no Docket tools.");
        if (!client) return rpcError(msg, 'Docket is unreachable right now: try again in a minute.');
        const sent = yield* Effect.tryPromise({
          try: () => client.mcp({ thread, ...(who ? { companion: who } : {}), message: msg }),
          catch: (error) => error,
        }).pipe(Effect.result);
        return sent._tag === 'Success'
          ? sent.success.message
          : rpcError(msg, `Docket is unreachable: ${errorText(sent.failure)}`);
      });

    const serve = (
      reply: FastifyReply,
      got: { msg: Message; thread: string } | undefined,
      out: (g: { msg: Message; thread: string }) => Effect.Effect<Answer, unknown>,
    ) => (got ? run.promise(Effect.map(out(got), (done) => answer(reply, done))) : Promise.resolve(reply));

    return {
      register: (app, owners, link, channels) =>
        Effect.sync(() => {
          app.post('/mcp/channels', (req, reply) =>
            serve(reply, authed(req, reply), (got) => channelsOut(owners, channels, got.msg, got.thread)),
          );
          app.post('/mcp', (req, reply) =>
            serve(reply, authed(req, reply), (got) => docketOut(owners, link, got.msg, got.thread)),
          );
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
