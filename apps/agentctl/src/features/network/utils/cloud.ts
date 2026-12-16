// One run of the Cloudflare steps: the cluster, the account's API and the plan changes go through.
import type { Cluster } from '@/core/config.ts';
import type { Json, Plan } from '@/core/util.ts';
import type { Effect } from 'effect';
import type { ApiError } from '@/features/network/errors.ts';
import { s } from './json.ts';
import type { Method } from './types.ts';

export interface CloudflareApi {
  readonly token: string;
  // Cloudflare's `result`: an object, a list of them, a string (tunnel token) or null.
  call(method: Method, path: string, body?: unknown): Effect.Effect<unknown, ApiError>;
  list(method: Method, path: string): Effect.Effect<Json[], ApiError>;
  object(method: Method, path: string, body?: unknown): Effect.Effect<Json, ApiError>;
}

export interface Cloud {
  readonly cfg: Cluster;
  readonly api: CloudflareApi;
  readonly plan: Plan;
  readonly account: string;
  readonly name: string;
  readdIdp: boolean; // --readd-idp: add back IdP hosts a person removed
  orgSignIn: boolean | undefined; // whether the account lets every app sign in with the client (read once)
}

// agentlab only touches resources named agentlab-<cluster>[-suffix].
export function named(cloud: Pick<Cloud, 'name'>, name: string): string {
  return name ? `${cloud.name} ${name}` : cloud.name;
}

// A Gateway rule agentlab made for this cluster (by its name).
export function isOurs(cloud: Pick<Cloud, 'name'>, rule: Json): boolean {
  const name = s(rule['name']);
  return name === cloud.name || name.startsWith(`${cloud.name} `);
}
