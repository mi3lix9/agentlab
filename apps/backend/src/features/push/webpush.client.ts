// Web push for what needs you (the installed hub app, or a browser that allows it; on an iPhone only once the hub is on
// the Home Screen): the hub's VAPID key, made once (<data>/push/vapid.pem, 0600, PKCS8 as the Python hub made it), and
// the push itself, encrypted for one subscription (the subscriptions are in hub.db). A push names who waits and where,
// never the message.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { Context, Effect, Layer } from 'effect';
import { sha256Hex } from '@agentlab/platform/utils/hash';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { now } from '@/core/utils/clock.ts';
import { b64 } from './utils/base64.ts';
import { encrypt, rawPublic } from './utils/encrypt.ts';
import type { Message, Subscription } from './utils/types.ts';

export const CONTACT = 'mailto:hub@agentlab.invalid'; // push services want a contact in the key's claims; no one's real

export interface WebPushClient {
  readonly folder: string;
  // what the browser subscribes with (applicationServerKey): the uncompressed P-256 point
  readonly publicKey: Effect.Effect<string>;
  // the Authorization header for a push to `endpoint`: a JWT signed with the hub's key (RFC 8292)
  readonly vapid: (endpoint: string, at?: number) => Effect.Effect<string>;
  // one push; the HTTP status (0 when unreachable). The Topic (a hash of the case) replaces an undelivered one
  readonly send: (
    sub: Subscription,
    message: Message,
    caseKey: string,
    fetcher?: typeof fetch,
  ) => Effect.Effect<number>;
}

export class PushWebpushClient extends Context.Service<PushWebpushClient, WebPushClient>()(
  'agentlab/push/PushWebpushClient',
) {
  static make(data: string): WebPushClient {
    const folder = join(data, 'push');
    let key: KeyObject | undefined;

    // The hub's VAPID key, made the first time it is needed and kept: subscriptions are bound to its public half.
    const signer = Effect.sync((): KeyObject => {
      if (key) return key;
      const path = join(folder, 'vapid.pem');
      let pem: string;
      try {
        pem = readFileSync(path, 'utf8');
      } catch {
        mkdirSync(folder, { recursive: true });
        const made = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
        const text = made.export({ format: 'pem', type: 'pkcs8' }).toString();
        try {
          const fd = openSync(path, 'wx', 0o600);
          try {
            writeSync(fd, text);
          } finally {
            closeSync(fd);
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        pem = readFileSync(path, 'utf8');
      }
      key = createPrivateKey(pem);
      return key;
    });
    const publicKey = Effect.map(signer, (k) => b64(rawPublic(createPublicKey(k))));
    const vapid = (endpoint: string, at = now()): Effect.Effect<string> =>
      Effect.gen(function* vapiding() {
        const u = new URL(endpoint);
        const head = b64(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
        const claims = b64(
          Buffer.from(
            // a JWT's exp counts seconds
            JSON.stringify({
              aud: `${u.protocol}//${u.host}`,
              exp: Math.trunc(at / SECOND_MS) + 12 * 3600,
              sub: CONTACT,
            }),
          ),
        );
        const signature = sign('sha256', Buffer.from(`${head}.${claims}`), {
          key: yield* signer,
          dsaEncoding: 'ieee-p1363',
        });
        return `vapid t=${head}.${claims}.${b64(signature)}, k=${yield* publicKey}`;
      });

    return {
      folder,
      publicKey,
      vapid,
      send: (sub, message, caseKey, fetcher = fetch) =>
        Effect.gen(function* sending() {
          const authorization = yield* vapid(sub.endpoint);
          return yield* Effect.promise(async () => {
            try {
              const res = await fetcher(sub.endpoint, {
                method: 'POST',
                headers: {
                  Authorization: authorization,
                  'Content-Encoding': 'aes128gcm',
                  'Content-Type': 'application/octet-stream',
                  TTL: '86400',
                  Urgency: 'high',
                  Topic: sha256Hex(caseKey, 32),
                },
                body: encrypt(sub, Buffer.from(JSON.stringify(message))),
                signal: AbortSignal.timeout(15_000),
              });
              await res.arrayBuffer();
              return res.status;
            } catch {
              return 0;
            }
          });
        }).pipe(Effect.catchDefect(() => Effect.succeed(0))),
    };
  }

  static layer(data: string): Layer.Layer<PushWebpushClient> {
    return Layer.succeed(PushWebpushClient, PushWebpushClient.make(data));
  }
}
