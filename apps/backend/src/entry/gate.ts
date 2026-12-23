// Start the gate; auth.mode "none" needs GATE_ALLOW_NONE=1 so a test config can't open a real server.
import { auditLog } from '@agentlab/platform/audit';
import { logger, type Logger } from '@agentlab/platform/log';
import { runMain } from '@agentlab/platform/io/main';
import { Http } from '@/core/http.ts';
import { Log } from '@/core/log.ts';
import { Runner } from '@/core/runner.ts';
import { Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import { PairingClient, type BrowserSession } from '@/features/pairing/index.ts';
import {
  LOCAL,
  noneAllowed,
  SessionsAuditService,
  SessionsConfigService,
  SessionsController,
  parseRange,
  SessionsEdgeService,
  type SessionsEdge,
  SessionsLayer,
  SessionsNetbirdService,
  SessionsOidcService,
  SessionsOnboardingClient,
  SessionsSecretsService,
  SessionsTokensService,
  type SessionsAudit,
  type SessionsConfig,
  type SessionsNetbird,
  type SessionsOidc,
  type SessionsOnboarding,
  type SessionsTokens,
} from '@/features/sessions/index.ts';

export const DEFAULT_CONFIG = '/etc/agentlab/cluster.json';

// What the gate is made of: each part is a service's layer below, so a test swaps it for a fake.
export interface Parts {
  config: SessionsConfig;
  keys: SessionsTokens;
  onboarding: SessionsOnboarding;
  pairing: BrowserSession; // asks the agent's Accounts app to sign a browser in to T3
  oidc: SessionsOidc; // without GATE_SECRETS: no proofs, no HTTPS sign-in
  netbird: SessionsNetbird; // auth.mode netbird: who a peer's address is, from NetBird's management API
  audit: SessionsAudit; // an admin's open of another person's agent, written down (without GATE_AUDIT: nowhere)
  edge: SessionsEdge; // which socket addresses are answered (GATE_FROM, GATE_CLUSTER)
  log: Logger;
}

// The gate as configured by its environment, or the exit code it refuses to start with.
export function fromEnv(env: Record<string, string | undefined> = process.env): Parts | number {
  const log = logger('gate');
  const config = SessionsConfigService.make(env['GATE_CONFIG'] || DEFAULT_CONFIG, log);
  const cfg = config.current();
  if (cfg?.mode === 'none') {
    if (!noneAllowed()) {
      log.error('auth.mode is "none" but GATE_ALLOW_NONE is not 1: refusing to start');
      return 2;
    }
    log.warn(`!!! auth.mode none: EVERY request is allowed as ${LOCAL}. Local testing only. !!!`);
  } else if (!cfg || (cfg.mode === 'cloudflare-access' && (!cfg.team || !cfg.audience))) {
    log.warn('auth.cloudflare.team / audience missing: every request will be denied until cluster.json has them');
  }
  const folder = env['GATE_SECRETS'] ?? '';
  const secrets = folder ? SessionsSecretsService.make(folder) : undefined;
  if (cfg?.mode !== 'none' && !secrets?.get('key')) {
    log.warn('no session key in GATE_SECRETS: the hub trusts no answer of the gate until agentctl apply ran');
  }
  if (cfg?.mode === 'netbird' && !secrets?.get('netbirdToken')) {
    log.warn('no NetBird token in GATE_SECRETS: every request is refused until agentctl apply copied it');
  }
  if (cfg?.https && !secrets?.ready()) {
    log.warn('HTTPS sign-in has no client yet: HTTPS requests are refused until agentctl cloudflare setup ran');
  }
  const cluster = parseRange(env['GATE_CLUSTER']);
  if (env['GATE_CLUSTER']?.trim() && !cluster) {
    log.error(`GATE_CLUSTER is not an IPv4 CIDR (${env['GATE_CLUSTER']}): refusing to start`);
    return 2;
  }
  if (!cluster) log.warn('GATE_CLUSTER is not set: every address is answered, containers of the agents too');
  const edge = SessionsEdgeService.make(env['GATE_FROM'], cluster);
  const accountsKeys = env['GATE_ACCOUNTS_KEYS'] ?? '';
  const onboarding = SessionsOnboardingClient.make(log, SessionsOnboardingClient.ask(accountsKeys));
  return {
    config,
    keys: SessionsTokensService.make(log),
    onboarding,
    pairing: PairingClient.ask(accountsKeys),
    oidc: SessionsOidcService.make(secrets, log),
    netbird: SessionsNetbirdService.make(secrets, log),
    audit: SessionsAuditService.make(auditLog(env['GATE_AUDIT'] ?? ''), log),
    edge,
    log,
  };
}

// The one place the services are put together.
export function layerOf(parts: Parts): Layer.Layer<SessionsController> {
  const around = Layer.mergeAll(
    SessionsConfigService.layer(parts.config),
    SessionsTokensService.layer(parts.keys),
    SessionsOidcService.layer(parts.oidc),
    SessionsNetbirdService.layer(parts.netbird),
    SessionsAuditService.layer(parts.audit),
    SessionsEdgeService.layer(parts.edge),
    SessionsOnboardingClient.layer(parts.onboarding),
    PairingClient.layer(parts.pairing),
    Runner.layer(Effect),
  );
  return SessionsLayer.pipe(Layer.provide(around));
}

export function buildGate(parts: Parts): Promise<FastifyInstance> {
  const make = Effect.gen(function* building() {
    return (yield* SessionsController).build();
  });
  return Effect.runPromise(make.pipe(Effect.provide(layerOf(parts))));
}

// Runs until stopped; the exit code it refuses to start with ends the process at once.
export const main = Effect.gen(function* gateProgram() {
  const http = yield* Http;
  const parts = fromEnv();
  if (typeof parts === 'number') return yield* Effect.sync(() => process.exit(parts));
  const port = Number(process.env['GATE_PORT'] || 8080);
  const app = yield* Effect.promise(() => buildGate(parts));
  yield* Effect.addFinalizer(() => Effect.promise(() => app.close()));
  yield* http.serve(app, { host: '0.0.0.0', port });
  parts.log.info(`gate listening on :${port}`);
  return yield* Effect.never;
});

if (import.meta.main) {
  // `Log` starts the wide events, one per request
  runMain(Effect.scoped(main).pipe(Effect.provide(Layer.mergeAll(Log.layer('gate'), Http.layer))));
}
