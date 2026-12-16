// Keeping each provider's rolling usage window running: a tiny ping per signed-in provider (a subscription's window
// only starts on its first request, so a ping just after each reset means the next window is always already running).
import { z } from 'zod';

// Times are epoch ms. reason: why the last ping failed.
export const KeepalivePing = z.object({ at: z.number(), ok: z.boolean(), reason: z.string().nullable() });
export type KeepalivePing = z.infer<typeof KeepalivePing>;

export const KeepaliveProvider = z.object({
  instance: z.string(),
  driver: z.string(),
  model: z.string(), // the quick tier's model the ping runs on
  last: KeepalivePing.nullable(), // null: never pinged
  next: z.number().nullable(), // when the next ping runs; null: none scheduled (off, or not signed in)
  signedIn: z.boolean(),
  tries: z.number(), // failed pings in a row
});
export type KeepaliveProvider = z.infer<typeof KeepaliveProvider>;

export const KeepaliveView = z.object({ enabled: z.boolean(), providers: z.array(KeepaliveProvider) });
export type KeepaliveView = z.infer<typeof KeepaliveView>;

export const KeepaliveSave = z.object({ enabled: z.boolean() });
export type KeepaliveSave = z.infer<typeof KeepaliveSave>;
