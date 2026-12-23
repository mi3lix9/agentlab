// The hub's Accounts page: everything it shows.
import type { Page } from '@agentlab/core/accounts';
import { wireSeconds, wireSecondsOrNull } from '@agentlab/core/wire-time';
import type { Queue } from 'bullmq';
import type { Ctx } from '@/core/agent-ctx.ts';
import { envfile } from '@/features/agent-settings/index.ts';
import { status as codeIndexStatus } from '@/features/code-index/index.ts';
import { claudeai, codemode, connectors, type SigninState } from '@/features/connectors/index.ts';
import { browserUp } from '@/core/browser.ts';
import { takeFlash } from './flash.ts';
import * as onboarding from './onboarding.ts';
import * as pool from './pool.ts';
import * as signin from './signin.ts';

const PROBE_MS = 4000; // the page waits this long for a computer that went quiet

// A connector's sign-in as the keeper holds it (the connectors feature's SigninKeeper).
export type SigninOf = (server: string) => SigninState;

// The page's wire says epoch seconds for a window's reset and for the code index's update (wire-time.ts).
const poolToWire = (state: Page['pool']): Page['pool'] => ({
  ...state,
  accounts: state.accounts.map((a) => ({
    ...a,
    windows: a.windows.map((w) => ({ ...w, resetsAt: wireSecondsOrNull(w.resetsAt) })),
  })),
});

const codeIndexToWire = (status: Awaited<ReturnType<typeof codeIndexStatus>>): Page['codeIndex'] => {
  const { updated, ...rest } = status;
  return updated === undefined ? rest : { ...rest, updated: wireSeconds(updated) };
};

async function connector(
  ctx: Ctx,
  key: string,
  srv: connectors.Server,
  signin: SigninOf,
): Promise<Page['connectors'][number]> {
  const needsSignin = srv.added && signin(key) === 'needs_signin';
  const out: Page['connectors'][number] = {
    key,
    name: srv.name,
    what: srv.what,
    added: srv.added,
    custom: !Object.hasOwn(connectors.CATALOG, key),
    ready: srv.added && !needsSignin && connectors.signedIn(ctx, key),
  };
  if (needsSignin) out.needsSignin = true;
  if (srv.token) {
    const header = connectors.load(ctx)[key]?.header ?? '';
    const answer = await connectors.reach(ctx, srv.url ?? '', header, PROBE_MS);
    return { ...out, token: true, ready: answer === 'ok', offline: answer === 'offline' };
  }
  if (srv.added) out.flow = await connectors.loginState(ctx, key);
  return out;
}

export async function page(
  ctx: Ctx,
  signIns: signin.SignIns,
  devices: Page['devices'],
  signinOf: SigninOf,
  indexQueue?: Queue,
): Promise<Page> {
  const flow = (f: string) => signin.flowOf(ctx, signIns, f);
  const github = { ...(await flow('github')), mcpReady: 'github' in connectors.load(ctx) };
  return {
    agent: ctx.env.agentId,
    owner: ctx.env.owner,
    notice: takeFlash(ctx),
    keys: Object.entries(signin.KEYS).map(([label, value]) => ({ label, value })),
    ai: await Promise.all(signin.AI_FLOWS.map(flow)),
    github,
    tools: await Promise.all(signin.TOOL_FLOWS.map(flow)),
    connectors: await Promise.all(
      Object.entries(connectors.servers(ctx)).map(([k, s]) => connector(ctx, k, s, signinOf)),
    ),
    pool: poolToWire(await pool.state(ctx)),
    devices,
    onboarding: await onboarding.state(ctx, signIns),
    env: envfile.masked(ctx.paths.envFile),
    browserUp: await browserUp(),
    codeMode: codemode.on(ctx),
    claudeaiConnectors: claudeai.on(ctx),
    codeIndex: codeIndexToWire(await codeIndexStatus(ctx, indexQueue)),
  };
}
