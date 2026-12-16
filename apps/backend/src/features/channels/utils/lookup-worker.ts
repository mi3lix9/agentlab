// The thread that asks the channels service a lookup while the companion's own thread waits for it (link.ts
// SyncLookups): the Transport contract's sync calls get the service's answer there and then.
import { fetched } from '@agentlab/platform/io/http';
import type { LookupAsk } from './link.ts';

declare const self: Worker;

self.onmessage = async (e: MessageEvent<LookupAsk>) => {
  const { sab, url, key, body } = e.data;
  const flag = new Int32Array(sab, 0, 2);
  const bytes = new Uint8Array(sab, 8);
  let out = new Uint8Array();
  try {
    const res = await fetched(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body,
      signal: AbortSignal.timeout(2_000),
    });
    if (res.ok) out = new TextEncoder().encode(await res.text());
  } catch {
    // unreachable: the caller takes its fallback
  }
  const fits = out.length <= bytes.length;
  if (fits) bytes.set(out);
  flag[1] = fits ? out.length : 0;
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
};
