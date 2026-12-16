// The agent's MCP servers in Claude Code and Codex, and the key their relays send: the Accounts app registers the
// `docket` and `channels` servers (stdio relays in the agent image) and keeps this agent's key.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { readText, writeSecret } from '@agentlab/platform/files';
import { errorText } from '@agentlab/platform/utils/text';
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { writeText } from '@/core/files.ts';
import { shQuote } from '@/core/shell.ts';
import { CodexConfigRefused } from './errors.ts';
import { CHANNELS_SERVER, DOCKET_SERVER, withBlock, type Served } from './utils/register.ts';

export class DocketMcpRegisterService extends Context.Service<
  DocketMcpRegisterService,
  {
    // the agent's key (0600, made once): the relay sends it, so only this agent's chats reach its Docket tools
    readonly ensureKey: Effect.Effect<string>;
    // our block in Codex's config, added or taken out
    readonly writeCodex: (add?: boolean, served?: Served) => Effect.Effect<void, CodexConfigRefused>;
    // the `docket` and `channels` servers in Claude Code (user scope) and Codex, through their relays; '' or what went
    // wrong. The relays ship in the agent image only: without one (the host agent) its server is removed.
    readonly register: (served?: readonly Served[]) => Effect.Effect<string, CodexConfigRefused>;
  }
>()('agentlab/docket-mcp/DocketMcpRegisterService', {
  make: Effect.gen(function* docketMcpRegister() {
    const ctx = yield* AgentCtx;
    const ensureKey = Effect.sync(() => {
      const found = (readText(ctx.paths.docketMcpKey) ?? '').trim();
      if (found) return found;
      const made = randomBytes(32).toString('hex');
      mkdirSync(dirname(ctx.paths.docketMcpKey), { recursive: true, mode: 0o700 }); // a new agent's first start
      writeSecret(ctx.paths.docketMcpKey, made);
      return made;
    });
    const writeCodex = (add = true, served: Served = DOCKET_SERVER) =>
      Effect.try({
        try: () => {
          const config = existsSync(ctx.paths.codexConfig) ? (readText(ctx.paths.codexConfig) ?? '') : '';
          const text = withBlock(config, add, served);
          if (text === undefined) return;
          Bun.TOML.parse(text); // never write a config Codex can't read
          writeText(ctx.paths.codexConfig, text);
        },
        catch: (error) => new CodexConfigRefused({ message: errorText(error) }),
      });
    const register = (served: readonly Served[] = [DOCKET_SERVER, CHANNELS_SERVER]) =>
      Effect.gen(function* registerServers() {
        const why: string[] = [];
        for (const s of served) {
          const here = existsSync(s.relay);
          yield* writeCodex(here, s);
          yield* Effect.promise(() => ctx.sh.run(`claude mcp remove ${s.name} -s user`));
          if (!here) continue;
          const r = yield* Effect.promise(() =>
            ctx.sh.run(
              `claude mcp add-json ${s.name} ${shQuote(JSON.stringify({ type: 'stdio', command: s.relay }))} -s user`,
            ),
          );
          if (r.code) why.push(`Claude Code did not take the ${s.name} tools: ${r.out.slice(0, 200)}`);
        }
        return why.join('; ');
      });
    return { ensureKey, writeCodex, register };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
