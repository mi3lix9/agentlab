// Phone pushes through a Bark server (BARK_URL): each person's own iPhone, optionally encrypted with their key.
import { Context, Effect, Layer } from 'effect';
import { text } from '@/core/utils/shapes.ts';
import { randomText, type BarkSettings } from './utils/settings.ts';
import { type KeyState, NO_TOKEN, type Result, aesCbc } from './utils/bark.ts';
import type { Ping } from './utils/types.ts';

export interface BarkClient {
  readonly url: string;
  // why this person can't be sent anything at all ('' when they can)
  readonly unsendable: (s: BarkSettings) => string;
  // the request body for one push; a long body is cut to fit APNs' 4 KB
  readonly payload: (p: Ping, s: BarkSettings) => Record<string, unknown>;
  readonly post: (payload: Record<string, unknown>) => Effect.Effect<Result>;
  // whether the Bark server knows this device key (the phone added this server and got it from there), and holds a push
  // token for it: bark-server answers 400 "device token invalid" for a key whose token is empty
  readonly check: (key: string) => Effect.Effect<KeyState>;
  readonly serverUp: Effect.Effect<boolean>;
}

export class PushBarkClient extends Context.Service<PushBarkClient, BarkClient>()('agentlab/push/PushBarkClient') {
  static make(url: string, fetcher: typeof fetch = fetch): BarkClient {
    return {
      url,
      unsendable: (s) => {
        if (!url) return 'no Bark server configured (BARK_URL)';
        if (!s.device_key) return 'no device key yet';
        return '';
      },
      payload: (p, s) => {
        const msg: Record<string, string> = {};
        const fields: [string, string][] = [
          ['title', p.title],
          ['subtitle', p.subtitle],
          ['body', p.body || ' '],
          ['group', p.group],
          ['level', p.level],
          ['sound', s.sound],
          ['url', p.url],
        ];
        for (const [k, v] of fields) if (v) msg[k] = v;
        const limit = s.encrypt ? 2600 : 3500;
        while (Buffer.byteLength(JSON.stringify(msg)) > limit && (msg['body'] ?? '').length > 200) {
          const body = msg['body'] ?? '';
          const cut = body.slice(0, Math.trunc(body.length * 0.85));
          msg['body'] = `${cut.includes(' ') ? cut.slice(0, cut.lastIndexOf(' ')) : cut}…`;
        }
        let out: Record<string, unknown>;
        if (s.encrypt) {
          const iv = randomText();
          const sealed = aesCbc(Buffer.from(s.enc_key), Buffer.from(iv), Buffer.from(JSON.stringify(msg)));
          // body: shown only if the app can't decrypt
          out = {
            device_key: s.device_key,
            ciphertext: sealed.toString('base64'),
            iv,
            level: p.level,
            group: p.group,
            url: p.url,
            body: 'Agent update',
          };
        } else {
          out = { device_key: s.device_key, ...msg };
        }
        return Object.fromEntries(Object.entries(out).filter(([, v]) => v));
      },
      post: (payload) =>
        Effect.promise(async (): Promise<Result> => {
          try {
            const res = await fetcher(`${url}/push`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json; charset=utf-8' },
              body: JSON.stringify(payload),
              signal: AbortSignal.timeout(15_000),
            });
            const answer = await res.text();
            let said: { code?: unknown; message?: unknown } = {};
            try {
              said = JSON.parse(answer || '{}') as typeof said;
            } catch {
              return [false, (answer || `HTTP ${res.status}`).slice(0, 200), res.status];
            }
            if (!res.ok) return [false, (text(said.message) || `HTTP ${res.status}`).slice(0, 200), res.status];
            return [said.code === 200, text(said.message), res.status];
          } catch (error) {
            return [false, String(error).slice(0, 160), 0];
          }
        }),
      check: (key) =>
        Effect.promise(async (): Promise<KeyState> => {
          try {
            const res = await fetcher(`${url}/register/${encodeURIComponent(key)}`, {
              signal: AbortSignal.timeout(5000),
            });
            const said = (await res.json()) as { code?: unknown; message?: unknown };
            if (said.code === 200) return 'ok';
            return NO_TOKEN.test(text(said.message)) ? 'no-token' : 'unknown';
          } catch {
            return 'unknown';
          }
        }),
      serverUp: Effect.promise(async () => {
        if (!url) return false;
        try {
          const res = await fetcher(`${url}/ping`, { signal: AbortSignal.timeout(3000) });
          return ((await res.json()) as { code?: unknown }).code === 200;
        } catch {
          return false;
        }
      }),
    };
  }

  static layer(url: string, fetcher: typeof fetch = fetch): Layer.Layer<PushBarkClient> {
    return Layer.succeed(PushBarkClient, PushBarkClient.make(url, fetcher));
  }
}
