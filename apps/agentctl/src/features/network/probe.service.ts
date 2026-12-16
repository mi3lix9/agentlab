// What the edge answers: its certificate for a name, and whether plain HTTP is sent on to HTTPS.
import { Context, Effect, Layer } from 'effect';
import { connect as tcpConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { Util, type UtilApi } from '@/core/util.ts';
import { render } from '@/features/stacks/index.ts';

export interface NetworkProbe {
  // [days the edge's certificate for `host` stays valid, ''] when trusted, else [null, why]
  readonly edgeCertificate: (
    host: string,
    address?: string,
    port?: number,
    timeout?: number,
  ) => Effect.Effect<[number | null, string]>;
  // [true, ''] when plain HTTP for `host` on the edge redirects to https, else [false, what came back]
  readonly edgeRedirect: (
    host: string,
    address?: string,
    port?: number,
    timeout?: number,
  ) => Effect.Effect<[boolean, string]>;
}

export class NetworkProbeService extends Context.Service<NetworkProbeService, NetworkProbe>()(
  'agentlab/network/NetworkProbeService',
) {
  static make(util: UtilApi): NetworkProbe {
    const edgeCertificate = (
      host: string,
      address: string = render.EDGE_IP,
      port = 443,
      timeout = 5,
    ): Effect.Effect<[number | null, string]> =>
      Effect.gen(function* probing() {
        const got = yield* Effect.promise(
          () =>
            new Promise<{ until: string } | { why: string }>((done) => {
              const sock = tlsConnect({ host: address, port, servername: host, timeout: timeout * 1000 }, () => {
                const cert = sock.getPeerCertificate();
                sock.end();
                done({ until: cert.valid_to });
              });
              sock.on('error', (e) => {
                done({ why: e.message });
              });
              sock.on('timeout', () => {
                sock.destroy();
                done({ why: 'timed out' });
              });
            }),
        );
        if ('why' in got) return [null, got.why] as [number | null, string];
        const until = Date.parse(got.until);
        if (!got.until || Number.isNaN(until))
          return [null, 'the certificate names no expiry'] as [number | null, string];
        const now = yield* util.now;
        return [Math.trunc((until / 1000 - now) / 86400), ''] as [number | null, string];
      });

    const edgeRedirect = (
      host: string,
      address: string = render.EDGE_IP,
      port = 80,
      timeout = 5,
    ): Effect.Effect<[boolean, string]> =>
      Effect.promise(
        () =>
          new Promise<[boolean, string]>((done) => {
            const request = `GET / HTTP/1.1\r\nHost: ${host}\r\nAccept: text/html\r\nConnection: close\r\n\r\n`;
            const sock = tcpConnect({ host: address, port, timeout: timeout * 1000 }, () => {
              sock.write(request);
            });
            sock.once('data', (chunk: Buffer) => {
              sock.destroy();
              const head = chunk.toString('latin1');
              const status = head.split(' ').length > 2 ? (head.split(' ')[1] ?? '?') : '?';
              const location =
                head
                  .split('\r\n')
                  .find((x) => x.toLowerCase().startsWith('location:'))
                  ?.slice('location:'.length)
                  .trim() ?? '';
              if (['301', '302', '307', '308'].includes(status) && location.startsWith(`https://${host}/`))
                done([true, '']);
              else done([false, `HTTP ${status}${location ? ` to ${location}` : ' without a redirect'}`]);
            });
            sock.on('error', (e) => {
              done([false, e.message]);
            });
            sock.on('timeout', () => {
              sock.destroy();
              done([false, 'timed out']);
            });
          }),
      );

    return { edgeCertificate, edgeRedirect };
  }

  static layer: Layer.Layer<NetworkProbeService, never, Util> = Layer.effect(
    NetworkProbeService,
    Effect.gen(function* made() {
      return NetworkProbeService.of(NetworkProbeService.make(yield* Util));
    }),
  );
}
