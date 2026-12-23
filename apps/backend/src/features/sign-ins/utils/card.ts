// What the agent's card says of its sign-ins: each flow's state, each connector's, and whether onboarding is done.
import type { Summary } from '@agentlab/core/accounts';
import { connectors } from '@/features/connectors/index.ts';
import type { Ctx } from '@/core/agent-ctx.ts';
import * as onboarding from './onboarding.ts';
import type { SigninOf } from './page.ts';
import { FLOWS, type SignIns } from './signin.ts';

export async function cardOf(
  ctx: Ctx,
  signIns: SignIns,
  signinOf: SigninOf,
): Promise<Pick<Summary, 'accounts' | 'connectors' | 'onboarded'>> {
  const accounts: Summary['accounts'] = {};
  for (const flow of Object.keys(FLOWS)) {
    const s = await signIns.status(flow);
    accounts[flow] = { signedIn: s.signedIn, detail: s.detail, active: await ctx.logins.sessions.active(flow) };
  }
  const conns: Summary['connectors'] = {};
  for (const [k, s] of Object.entries(connectors.servers(ctx))) {
    conns[k] = { name: s.name, added: s.added, signedIn: s.added && connectors.connected(ctx, k) };
    if (s.added && signinOf(k) === 'needs_signin') conns[k].needsSignin = true;
  }
  return { accounts, connectors: conns, onboarded: (await onboarding.state(ctx, signIns)).done };
}
