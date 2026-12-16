// How an agent's Accounts app is called, with its key from agentctl's <data>/secrets/accounts/<id>.key: by the gate,
// over the network, and by the host, through the agent's container or on the host agent's own address.
// `AccountsClient` is the service; `accountsAt` and `askAccounts` are its plain forms.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Call, CallError, Input, Output } from '@agentlab/core';
import { KEY_HEADER, KEYS_DIR, PORT } from '@agentlab/core/accounts';
import { HOST_AGENT_ADDRESS } from '@agentlab/platform/cluster';
import { readText } from '@agentlab/platform/files';
import { failed } from '@agentlab/platform/files/fs';
import type { FsError } from '@agentlab/platform/io/errors';
import { answer, curl } from '@agentlab/platform/rpc/curl';
import { Context, Effect, Layer } from 'effect';
import type { Runner } from './run.ts';

export const TIMEOUT_MS = 2_000;
export const ASK_S = 60;

// What the host's call needs of the host: where its secrets are and how it runs a command.
export interface Asking {
  readonly paths: { readonly secrets: string };
  readonly run: Runner;
}

// A client's options for an agent's Accounts app.
export interface Reach {
  base: string;
  timeoutMs: number;
  headers: Record<string, string>;
}

export interface AccountsClientApi {
  // the gate's: where an agent's Accounts app is reached, as a client's options
  at(keys: string, agentId: string, upstream: string): Effect.Effect<Reach, FsError>;
  // the host's (contracts' `runtime`, about the agent's T3, which the host never opens itself): `agentId`'s Accounts
  // app in container `cid`, where it listens on loopback, or the host agent's on the host's side of the edge network
  // with none: its answer, or the CallError it gave
  ask<C extends Call>(
    host: Asking,
    agentId: string,
    cid: string | null,
    spec: C,
    input: Input<C>,
  ): Effect.Effect<Output<C>, CallError>;
}

// throws what the system threw when the key file can't be read
export const accountsAt = (keys: string, agentId: string, upstream: string): Reach => {
  const key = /^[\w-]+$/.test(agentId) ? readFileSync(join(keys, `${agentId}.key`), 'utf8').trim() : '';
  return { base: `${upstream.replace(/\/+$/, '')}:${PORT}`, timeoutMs: TIMEOUT_MS, headers: { [KEY_HEADER]: key } };
};

// throws the CallError the agent's app gave
export const askAccounts = async <C extends Call>(
  host: Asking,
  agentId: string,
  cid: string | null,
  spec: C,
  input: Input<C>,
): Promise<Output<C>> => {
  const key = /^[\w-]+$/.test(agentId) ? (readText(join(host.paths.secrets, KEYS_DIR, `${agentId}.key`)) ?? '') : '';
  const base = cid ? `http://127.0.0.1:${PORT}` : `http://${HOST_AGENT_ADDRESS}:${PORT}`;
  const asked = curl(spec, input, base, { [KEY_HEADER]: key.trim() }, ASK_S);
  const argv = cid ? ['docker', 'exec', '-i', '-u', 'agent', cid, ...asked.argv] : asked.argv;
  const { code, out } = await host.run(argv, { timeoutMs: (ASK_S + 5) * 1000, stdin: asked.stdin });
  return answer(spec, code, out);
};

export class AccountsClient extends Context.Service<AccountsClient, AccountsClientApi>()('agentlab/AccountsClient') {
  static make(): AccountsClientApi {
    return {
      at: (keys, agentId, upstream) =>
        Effect.try({
          try: () => accountsAt(keys, agentId, upstream),
          catch: failed('read', join(keys, `${agentId}.key`)),
        }),
      ask: (host, agentId, cid, spec, input) =>
        Effect.tryPromise({
          try: () => askAccounts(host, agentId, cid, spec, input),
          catch: (error) => error as CallError,
        }),
    };
  }

  static layer: Layer.Layer<AccountsClient> = Layer.sync(AccountsClient, () => AccountsClient.make());
}
