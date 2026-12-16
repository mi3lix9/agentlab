// The names and files the Cloudflare steps work with.
import type { Cluster } from '@/core/config.ts';
import { render } from '@/features/stacks/index.ts';

export const CALLBACK = '/_agentlab/oidc/callback'; // must match the gate's
export const GATE_FILES: Record<string, string> = {
  client_id: 'oidc-client-id',
  client_secret: 'oidc-client-secret',
  key: 'session.key',
};
export const LIVE = 'https-live';
export const CERT_WAIT = 180;
export const CERT_WARN_DAYS = 14;

export function hostnames(cfg: Cluster): string[] {
  return render.publicHosts(cfg);
}

export function signedInHosts(cfg: Cluster): string[] {
  return [cfg.domain, cfg.hub_domain, cfg.coolify_domain].filter(Boolean);
}

export function pairHosts(cfg: Cluster): string[] {
  return cfg.agents.map((a) => a.pair_host).filter(Boolean);
}

// The names the people's Access application covers; render.privateNames adds Bark's, routed without Access.
export function privateHosts(cfg: Cluster): string[] {
  return [...signedInHosts(cfg), ...pairHosts(cfg)];
}

export function people(cfg: Cluster): string[] {
  return render.people(cfg);
}

export function gateDir(cfg: Cluster): string {
  return `${cfg.data}/${render.GATE_SECRETS_DIR}`;
}

// Which IdP hosts setup put in each Include list (by its API path), kept to tell a person's removal from never added.
export function idpStatePath(cfg: Cluster): string {
  return `${cfg.data}/state/cloudflare-idp.json`;
}
