// Files and Linear's upload host: a file fetched with the board's key (a redirect is followed only to that same host),
// and one sent to Linear's storage.
import { linearUpload, type FileType } from '@agentlab/core/docket';
import { Context, Effect, Layer } from 'effect';
import { LinearClient } from '@/features/linear/index.ts';
import { FileNotFound, FileTooLarge, FileUnreachable } from './errors.ts';
import { FilesConfig } from './utils/config.ts';
import { LINEAR_FILE_MAX, linearPutUrl, redirectTarget, uploadHeaders } from './utils/linear.ts';

const REDIRECTS = 3;
const FETCH_MS = 30_000;

export class FilesLinearClient extends Context.Service<
  FilesLinearClient,
  {
    // A file from Linear's upload host with the key; a redirect is followed only to that same host.
    readonly fetchFile: (
      key: string,
      start: URL,
    ) => Effect.Effect<Uint8Array, FileNotFound | FileTooLarge | FileUnreachable>;
    // Sends the bytes to Linear's storage, where the board's issues in Linear show them; the address they are served at.
    readonly sendFile: (
      key: string,
      type: FileType,
      name: string,
      bytes: Uint8Array,
    ) => Effect.Effect<string, FileUnreachable>;
  }
>()('agentlab/files/FilesLinearClient') {
  static readonly make = Effect.gen(function* make() {
    const linear = yield* LinearClient;
    const config = yield* FilesConfig;
    const get = config.fetch ?? fetch;
    const silent = new FileUnreachable({ message: 'Linear is not answering right now.' });
    const elsewhere = new FileUnreachable({ message: 'Linear sent that file somewhere else.' });
    const notTaken = new FileUnreachable({ message: 'Linear did not take the file. Try again in a minute.' });
    const tooLarge = new FileTooLarge({ message: 'That file is too large to show here.' });
    const cancel = (res: Response) =>
      Effect.ignore(Effect.tryPromise({ try: () => Promise.resolve(res.body?.cancel()), catch: (error) => error }));
    // the body, counted as it comes: reading stops as soon as it passes the cap
    const readCapped = (res: Response) =>
      Effect.gen(function* readCapped() {
        if (Number(res.headers.get('content-length') ?? 0) > LINEAR_FILE_MAX) {
          yield* cancel(res);
          return yield* Effect.fail(tooLarge);
        }
        if (!res.body) return new Uint8Array();
        const reader = res.body.getReader() as ReadableStreamDefaultReader<Uint8Array>; // Bun types a body's chunks any
        const parts: Uint8Array[] = [];
        let size = 0;
        for (;;) {
          const chunk = yield* Effect.tryPromise({ try: () => reader.read(), catch: () => silent });
          if (chunk.done) return Buffer.concat(parts);
          size += chunk.value.length;
          if (size > LINEAR_FILE_MAX) {
            yield* Effect.ignore(Effect.tryPromise({ try: () => reader.cancel(), catch: (error) => error }));
            return yield* Effect.fail(tooLarge);
          }
          parts.push(chunk.value);
        }
      });
    return {
      fetchFile: (key, start) =>
        Effect.gen(function* fetchFile() {
          let url: URL = start;
          for (let hop = 0; hop <= REDIRECTS; hop++) {
            const res: Response = yield* Effect.tryPromise({
              try: () =>
                get(url.href, {
                  headers: { authorization: key },
                  redirect: 'manual',
                  signal: AbortSignal.timeout(FETCH_MS),
                }),
              catch: () => silent,
            });
            if (res.status >= 300 && res.status < 400) {
              yield* cancel(res);
              const next = redirectTarget(res.headers.get('location'), url);
              if (!next) return yield* Effect.fail(elsewhere);
              url = next;
              continue;
            }
            if ([401, 403, 404, 410].includes(res.status)) {
              yield* cancel(res);
              return yield* Effect.fail(new FileNotFound({ message: 'Linear did not give that file.' }));
            }
            if (!res.ok) {
              yield* cancel(res);
              return yield* Effect.fail(silent);
            }
            return yield* readCapped(res);
          }
          return yield* Effect.fail(elsewhere);
        }),
      sendFile: (key, type, name, bytes) =>
        Effect.gen(function* sendFile() {
          const target = yield* Effect.mapError(linear.api(key).fileUpload(type, name, bytes.length), () => notTaken);
          const put = linearPutUrl(target.uploadUrl);
          const asset = linearUpload(target.assetUrl);
          if (!put || !asset) {
            return yield* Effect.fail(
              new FileUnreachable({ message: 'Linear gave an upload address Docket does not use.' }),
            );
          }
          const res = yield* Effect.tryPromise({
            try: () =>
              get(put.href, {
                method: 'PUT',
                headers: uploadHeaders(type, target.headers),
                body: bytes,
                redirect: 'error',
                signal: AbortSignal.timeout(FETCH_MS),
              }),
            catch: () => notTaken,
          });
          yield* cancel(res);
          if (!res.ok) return yield* Effect.fail(notTaken);
          return asset.href;
        }),
    } satisfies FilesLinearClient['Service'];
  });

  static readonly layer = Layer.effect(this, this.make);
}
