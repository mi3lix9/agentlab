// cloudflared in this program's own folder: downloaded once when it is not there, and kept only when its SHA-256 is the
// pinned one.
import { writeFileAtomicEffect } from '@agentlab/platform/files';
import { mkdir, rm } from '@agentlab/platform/files/fs';
import { request } from '@agentlab/platform/io/http';
import { sha256Hex } from '@agentlab/platform/utils/hash';
import { errorText } from '@agentlab/platform/utils/text';
import { Context, Effect, Layer } from 'effect';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Programs } from '@/core/programs.ts';
import { binDir } from '@/core/utils/paths.ts';
import { TunnelFailed } from './errors.ts';
import { assetFor, CLOUDFLARED_VERSION, cloudflaredPath, outdated, releaseBase } from './utils/cloudflared.ts';

export class TunnelCloudflaredService extends Context.Service<
  TunnelCloudflaredService,
  {
    // The program's path, downloaded first when it is not there (or is not this version).
    readonly ensure: (
      said: (line: string) => Effect.Effect<void>,
      dir?: string,
      platform?: NodeJS.Platform,
      arch?: NodeJS.Architecture,
    ) => Effect.Effect<string, TunnelFailed>;
  }
>()('agentlab/tunnel/TunnelCloudflaredService', {
  make: Effect.gen(function* making() {
    const programs = yield* Programs;
    const failed = (message: string) => new TunnelFailed({ message });
    const files = (error: { message: string }) => failed(error.message);

    // the program out of the .tgz macOS ships, unpacked in a folder of its own that goes with the scope
    const unpacked = (dir: string, file: string, bytes: Uint8Array): Effect.Effect<Uint8Array, TunnelFailed> =>
      Effect.scoped(
        Effect.gen(function* unpacking() {
          const work = yield* Effect.acquireRelease(
            Effect.sync(() => mkdtempSync(join(dir, 'get-'))),
            (folder) => Effect.ignore(rm(folder, { recursive: true, force: true })),
          );
          yield* writeFileAtomicEffect(join(work, file), bytes).pipe(Effect.mapError(files));
          const r = yield* programs.run('tar', ['-xzf', join(work, file), '-C', work, 'cloudflared'], {
            timeoutMs: 120_000,
          });
          if (r.code !== 0) return yield* failed(`could not unpack cloudflared: ${r.out.slice(0, 200)}`);
          return yield* Effect.sync(() => readFileSync(join(work, 'cloudflared')));
        }),
      );

    return {
      ensure: (said, dir = binDir(), platform = process.platform, arch = process.arch) =>
        Effect.gen(function* ensuring() {
          const target = cloudflaredPath(dir, platform);
          if (existsSync(target)) return target;
          const asset = assetFor(platform, arch);
          if (!asset) return yield* failed(`there is no cloudflared build for ${platform} on ${arch}`);
          yield* said(`Getting cloudflared ${CLOUDFLARED_VERSION} (about 40 MB, once)`);
          const res = yield* request(`${releaseBase()}/${asset.file}`, {
            redirect: 'follow',
            signal: AbortSignal.timeout(600_000),
          }).pipe(Effect.mapError((e) => failed(errorText(e.cause))));
          if (!res.ok) return yield* failed(`could not download cloudflared: ${asset.file} answered ${res.status}`);
          const bytes = yield* Effect.tryPromise({
            try: async () => new Uint8Array(await res.arrayBuffer()),
            catch: (error) => failed(errorText(error)),
          });
          if (sha256Hex(bytes) !== asset.sha256)
            return yield* failed("the cloudflared download's checksum doesn't match the pinned one: not using it");
          yield* mkdir(dir, { recursive: true, mode: 0o700 }).pipe(Effect.mapError(files));
          const program = asset.file.endsWith('.tgz') ? yield* unpacked(dir, asset.file, bytes) : bytes;
          // whole or not at all, runnable from the start
          yield* writeFileAtomicEffect(target, program, { mode: 0o755 }).pipe(Effect.mapError(files));
          // an older version's file is no use any more
          for (const old of outdated(readdirSync(dir), dir, target))
            yield* rm(old, { force: true }).pipe(Effect.mapError(files));
          return target;
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
