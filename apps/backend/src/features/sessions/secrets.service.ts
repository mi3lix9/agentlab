// GATE_SECRETS: the files agentctl writes (0400) for the gate, re-read when they change. The same files and format as
// the Python gate's, so nothing moves on the upgrade.
import { Context, Layer } from 'effect';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const FILES = {
  clientId: 'oidc-client-id',
  clientSecret: 'oidc-client-secret',
  key: 'session.key',
  netbirdToken: 'netbird-token', // NetBird's management API token (auth.mode netbird)
} as const;
const HTTPS_SIGN_IN: readonly SecretName[] = ['clientId', 'clientSecret', 'key']; // what `ready` means
export const LIVE = 'https-live'; // agentctl writes it once Access covers 443; plain HTTP is then redirected

export type SecretName = keyof typeof FILES;

export interface SessionsSecrets {
  readonly get: (name: SecretName) => string; // '' when unset
  readonly ready: () => boolean; // the HTTPS sign-in's client and the session key are set
  readonly live: () => boolean; // HTTPS sign-in is on
}

// The gate's secrets as the sessions' service sees them; without GATE_SECRETS (no folder) none is set.
export class SessionsSecretsService extends Context.Service<SessionsSecretsService, SessionsSecrets>()(
  'agentlab/sessions/SessionsSecretsService',
) {
  static make(folder: string | undefined): SessionsSecrets {
    const seen = new Map<string, { stamp: string; value: string }>();
    const get = (name: SecretName): string => {
      if (folder === undefined) return '';
      const path = join(folder, FILES[name]);
      let stamp: string;
      try {
        const st = statSync(path);
        stamp = `${st.mtimeMs}:${st.size}:${st.ino}`;
      } catch {
        return '';
      }
      const known = seen.get(path);
      if (known?.stamp === stamp) return known.value;
      let value: string;
      try {
        value = readFileSync(path, 'utf8').trim();
      } catch {
        return '';
      }
      seen.set(path, { stamp, value });
      return value;
    };
    const ready = (): boolean => HTTPS_SIGN_IN.every((k) => get(k));
    return {
      get,
      ready,
      live: () => folder !== undefined && existsSync(join(folder, LIVE)),
    };
  }

  static layer(folder: string | undefined): Layer.Layer<SessionsSecretsService> {
    return Layer.succeed(SessionsSecretsService, SessionsSecretsService.make(folder));
  }
}
