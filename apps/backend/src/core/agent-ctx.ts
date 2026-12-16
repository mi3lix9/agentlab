// What every part of the Accounts app works with: the agent's identity and files, the commands it runs and the
// sign-in sessions. The accounts entry provides the real one; tests build theirs with fakes.
import type { APPROVAL_REQUIRED, Cli, endedBy, T3Client, T3Unreachable } from '@agentlab/t3';
import type * as auth from '@agentlab/t3/auth';
import type { parse as limitOf } from '@agentlab/t3/db/limits';
import type { ModelSettings } from '@agentlab/core/models';
import { Context, Layer } from 'effect';
import type { Logger } from '@agentlab/platform/log';
import type { ShellRunner } from '@/core/shell.ts';
import type { AgentEnv, Paths } from '@/core/utils/agent-env.ts';
import type { Logins } from '@/core/utils/logins.ts';

// This agent's T3 as the Accounts app reaches it. The models feature makes it (ModelsT3Service) and is the one place
// the access is built from @agentlab/t3, so a feature the hub, the gate or the companion also loads never imports it.
// Each call looks at the app's paths and shell as they are now, so a test that moves T3 is followed.
export interface T3Access {
  client: () => T3Client;
  cli: () => Cli; // T3's CLI in the agent, for the pairing in `auth`
  userdata: () => string;
  auth: typeof auth;
  limit: typeof limitOf; // a usage limit in T3's words: whether it is one, and when it resets
  endedBy: typeof endedBy; // who ended a settled turn: T3's restart, the owner or the turn itself
  unreachable: (why: string) => T3Unreachable; // T3's own failure for a call that got no answer
  modelSettings: () => ModelSettings; // the owner's model settings for this agent
  approvalRequired: typeof APPROVAL_REQUIRED; // the mode a chat is held in until its owner approves
  checksRoot: () => string; // the "Watch checks" project's folder
}

export interface Ctx {
  env: AgentEnv;
  paths: Paths;
  sh: ShellRunner;
  logins: Logins;
  log: Logger;
  t3: T3Access;
  now(): number; // epoch ms
  fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
}

// The Ctx as the features' Effect services ask for it.
export class AgentCtx extends Context.Service<AgentCtx, Ctx>()('agentlab/accounts/AgentCtx') {
  static layer(ctx: Ctx): Layer.Layer<AgentCtx> {
    return Layer.succeed(AgentCtx, ctx);
  }
}
