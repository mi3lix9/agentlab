// The Docket service (contracts' `docket`, http://docket:8080 on network agentlab-docket). People reach it only
// through the hub, which forwards /api/docket/* as it came with the edge's identity headers and the gate's proof: the
// service finds the viewer itself, so a hub bug can't widen anyone's view.
import { client, type Client, type Output } from '@agentlab/core';
import { docket } from '@agentlab/core/docket';
import { Context, Layer } from 'effect';

export const FORWARD_TIMEOUT_MS = 60_000;

// What waits on the viewer in Docket and their newest notices, one per thing, as Docket made them
export type DocketNeeds = Output<typeof docket.needs>;

// A file's headers Docket sets that reach the browser as they are (how it is shown, how long it is kept).
export const FILE_HEADERS = ['content-disposition', 'content-security-policy', 'cross-origin-resource-policy'] as const;

export interface Forwarded {
  status: number;
  type: string;
  body: Uint8Array;
  etag: string; // '' : none
  cache: string; // Docket's Cache-Control ('' : none, so not kept)
  headers: Record<string, string>; // FILE_HEADERS Docket set
}

// One Docket listener as the hub asks it.
export interface DocketApi {
  readonly base: string;
  // the changes feed went live or down: what was kept is dropped
  changed(live: boolean): void;
  // Home's Docket rows for the viewer the identity headers prove; null when Docket doesn't answer (Home goes on).
  needs(identity: Record<string, string>): Promise<DocketNeeds | null>;
  // One request to /api/docket/*, passed on with only the identity headers, the body's type (JSON unless said) and the
  // page's If-None-Match.
  forward(
    method: string,
    pathAndQuery: string,
    identity: Record<string, string>,
    body?: Uint8Array,
    ifNoneMatch?: string,
    type?: string,
  ): Promise<Forwarded>;
}

// The Docket service's listener for everyone, and its listener for the published port's person (one-person clusters).
export interface DocketListeners {
  readonly main: DocketApi;
  readonly published: DocketApi | null;
  // the listener a request's own listener uses (the published one's for the published port)
  of(published: boolean): DocketApi;
}

export class InboxDocketClient extends Context.Service<InboxDocketClient, DocketListeners>()(
  'agentlab/inbox/InboxDocketClient',
) {
  static make(base: string, publishedBase = '', fetcher: typeof fetch = fetch): DocketListeners {
    const listener = (at: string): DocketApi => {
      const api = (identity: Record<string, string>): Client<typeof docket> =>
        client(docket, { base: at, headers: identity, timeoutMs: 10_000, fetch: fetcher });
      // each viewer's needs, kept while Docket's changes feed is open and has said nothing changed since
      const kept = new Map<string, Promise<DocketNeeds | null>>();
      let live = false;
      return {
        base: at,
        changed: (now) => {
          live = now;
          kept.clear();
        },
        needs: (identity) => {
          const who = JSON.stringify(identity);
          const found = kept.get(who);
          if (found) return found;
          const asked = api(identity)
            .needs({})
            .catch(() => null);
          if (!live) return asked;
          kept.set(who, asked);
          void asked.then((n) => {
            if (n === null && kept.get(who) === asked) kept.delete(who); // not an answer to keep
          });
          return asked;
        },
        forward: async (method, pathAndQuery, identity, body, ifNoneMatch, type = 'application/json') => {
          try {
            const res = await fetcher(at + pathAndQuery, {
              method,
              headers: {
                ...identity,
                ...(body ? { 'content-type': type } : {}),
                ...(ifNoneMatch ? { 'if-none-match': ifNoneMatch } : {}),
              },
              ...(body ? { body } : {}),
              signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
            });
            const headers: Record<string, string> = {};
            for (const name of FILE_HEADERS) {
              const value = res.headers.get(name);
              if (value) headers[name] = value;
            }
            return {
              status: res.status,
              type: res.headers.get('content-type') ?? 'application/json',
              body: new Uint8Array(await res.arrayBuffer()),
              etag: res.headers.get('etag') ?? '',
              cache: res.headers.get('cache-control') ?? '',
              headers,
            };
          } catch {
            const said = JSON.stringify({ error: 'Docket is not reachable right now.' });
            const failed = new TextEncoder().encode(said);
            return { status: 502, type: 'application/json', body: failed, etag: '', cache: '', headers: {} };
          }
        },
      };
    };
    const main = listener(base);
    const published = publishedBase ? listener(publishedBase) : null;
    return { main, published, of: (own) => (own ? (published ?? main) : main) };
  }

  static layer(base: string, publishedBase = '', fetcher?: typeof fetch): Layer.Layer<InboxDocketClient> {
    return Layer.sync(InboxDocketClient, () => InboxDocketClient.make(base, publishedBase, fetcher));
  }
}
