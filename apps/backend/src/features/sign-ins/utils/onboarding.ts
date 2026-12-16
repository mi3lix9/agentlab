// Onboarding: the gate keeps T3 closed until it is done (one AI sign-in, then the owner's explicit finish).
import type { z } from 'zod';
import type { Onboarding } from '@agentlab/core/accounts';
import { connectors } from '@/features/connectors/index.ts';
import type { Ctx } from '@/core/agent-ctx.ts';
import { pathExists, removeTree, writeText } from '@/core/files.ts';
import type { SignIns } from './signin.ts';

export async function state(ctx: Ctx, signIns: SignIns): Promise<z.infer<typeof Onboarding>> {
  const claude = (await signIns.status('claude')).signedIn;
  const codex = (await signIns.status('codex')).signedIn;
  const ready = claude || codex;
  const steps = [
    { id: 'claude', done: claude, optional: false },
    { id: 'codex', done: codex, optional: false },
    {
      id: 'connectors',
      done: Object.keys(connectors.load(ctx)).some((k) => connectors.connected(ctx, k)),
      optional: true,
    },
    { id: 'github', done: (await signIns.status('github')).signedIn, optional: true },
  ];
  return { done: ready && pathExists(ctx.paths.onboarded), ready, steps };
}

// '' when finished, else why not.
export async function finish(ctx: Ctx, signIns: SignIns): Promise<string> {
  const claude = (await signIns.status('claude')).signedIn;
  const codex = (await signIns.status('codex')).signedIn;
  if (!claude && !codex) return 'Sign in to Claude Code or Codex first.';
  writeText(ctx.paths.onboarded, `${new Date(ctx.now()).toISOString()}\n`);
  return '';
}

export function reset(ctx: Ctx): void {
  removeTree(ctx.paths.onboarded);
}
