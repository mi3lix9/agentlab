// T3 pairing links and paired devices, through @agentlab/t3/auth (the Ctx's T3 access: the accounts entry is the one
// that imports it); a link must name a host the pairing device can reach.
import type * as auth from '@agentlab/t3/auth';
import { Effect } from 'effect';
import type { z } from 'zod';
import type { Device, accounts } from '@agentlab/core/accounts';
import { isHostName } from '@agentlab/core/names';
import type { Ctx } from '@/core/agent-ctx.ts';
import type { RunApi } from '@/core/runner.ts';
import { published } from '@/features/agent-settings/index.ts';

const TTL = { browser: '5m', app: '10m' } as const;
export type Kind = keyof typeof TTL;
export const NO_DEVICE = 'No such device.';

type Paired = z.infer<typeof accounts.pair.output>;

// The T3 app calls a route Tailscale only by a *.ts.net name; a 100.64/10 address reads as VPN, a bare name as LAN.
function tailnetName(ctx: Ctx, name: string): string {
  const domain = ctx.env.domain.toLowerCase();
  if (ctx.env.authMode !== 'tailscale' || !domain.endsWith('.ts.net')) return name;
  const octets = name.split('.').map(Number);
  const cgnat = octets.length === 4 && octets[0] === 100 && (octets[1] ?? 0) >= 64 && (octets[1] ?? 0) <= 127;
  return cgnat || name === domain.split('.')[0] ? domain : name;
}

// http://host:port when T3 is published on a port and `host` is a plain host name, else ''.
function publishedBase(ctx: Ctx, host: string): string {
  const port = published(ctx.env, 't3');
  const name = tailnetName(ctx, host.trim().toLowerCase());
  const ok = Boolean(port) && isHostName(name);
  return ok ? `http://${name}:${port}` : '';
}

function hostFor(ctx: Ctx, kind: keyof typeof TTL): { host: string; reason: string } {
  // on a tailnet or NetBird network the connection itself carries who you are, so every device reaches the agent
  // at the one name: no pair_domain, and no per-device approval beyond T3's own pairing token
  if (kind === 'browser' || ctx.env.authMode === 'tailscale' || ctx.env.authMode === 'netbird') {
    return { host: ctx.env.domain, reason: ctx.env.domain ? '' : 'AGENTLAB_DOMAIN is not set' };
  }
  const host = ctx.env.pairHost;
  const reason = host
    ? ''
    : "The T3 app needs its own address for this agent (pair_domain in cluster.toml), which this cluster doesn't " +
      'have. Pair in a browser instead, or ask the admin to set it up.';
  return { host, reason };
}

// host: the host the hub page was opened with (used only when T3 is published on a port).
export function pair(ctx: Ctx, kind: keyof typeof TTL, label: string, host = ''): Effect.Effect<Paired> {
  return Effect.suspend(() => {
    let base = publishedBase(ctx, host);
    if (!base) {
      const found = hostFor(ctx, kind);
      if (!found.host) return Effect.succeed<Paired>({ available: false, reason: found.reason });
      const port = found.host === ctx.env.domain && ctx.env.agentsPort ? `:${ctx.env.agentsPort}` : '';
      base = `${ctx.env.scheme}://${found.host}${port}`;
    }
    const name = label.replace(/[^\w .@-]/g, '').slice(0, 40) || kind;
    const ask = { ttl: TTL[kind], label: name, baseUrl: base };
    return ctx.t3.auth.pair(ctx.t3.cli(), ask).pipe(
      Effect.map((made): Paired => ({ available: true, kind, ...made })),
      Effect.catch((e) => Effect.succeed<Paired>({ available: false, reason: e.why })),
    );
  });
}

// A browser's T3 sign-in done here, beside T3: [] when it is signed in already or T3 can't be asked (its wide event
// has why). `run` runs the credential's Effect for T3's Promise callback; `io` is for tests: a fake T3.
export function browserSession(
  ctx: Ctx,
  browser: auth.Browser,
  run: RunApi['promise'],
  io: auth.Io = {},
): Effect.Effect<string[]> {
  return Effect.suspend(() => {
    const base = ctx.env.t3Mcp.replace(/\/mcp$/, '');
    const ask = { ttl: TTL.browser, label: 'Browser', baseUrl: base };
    const mint = (): Promise<string> => run(ctx.t3.auth.pair(ctx.t3.cli(), ask).pipe(Effect.map((made) => made.token)));
    return ctx.t3.auth.signIn(base, browser, mint, io).pipe(Effect.catch(() => Effect.succeed([] as string[])));
  });
}

// [] when T3 can't say (its wide event has why).
export function devices(ctx: Ctx): Effect.Effect<z.infer<typeof Device>[]> {
  return Effect.suspend(() => ctx.t3.auth.devices(ctx.t3.cli())).pipe(Effect.catch(() => Effect.succeed([])));
}

// '' or why not; only paired devices, never other T3 sessions.
export function revoke(ctx: Ctx, sessionId: string): Effect.Effect<string> {
  return Effect.suspend(() => ctx.t3.auth.revoke(ctx.t3.cli(), sessionId)).pipe(
    Effect.as(''),
    Effect.catch((e) => Effect.succeed(e._tag === 'NoDevice' ? NO_DEVICE : e.why)),
  );
}
