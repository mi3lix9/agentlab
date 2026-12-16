// What reads a secret: a hidden prompt at a terminal, else stdin; tests replace these.
import { Context, Effect, Layer } from 'effect';
import { readSync } from 'node:fs';

export interface SecretsInput {
  readonly isatty: Effect.Effect<boolean>;
  // everything on stdin
  readonly stdin: Effect.Effect<string>;
  // a line typed without echo (stty off while it is read)
  readonly prompt: (question: string) => Effect.Effect<string>;
}

export class SecretsInputService extends Context.Service<SecretsInputService, SecretsInput>()(
  'agentlab/secrets/SecretsInputService',
) {
  static make(): SecretsInput {
    // one read of stdin: its size, -1 for "try again" (EAGAIN), 0 at its end (EOF)
    const readChunk = (buf: Buffer): Effect.Effect<number> =>
      Effect.try({
        try: () => readSync(0, buf, 0, buf.length, null),
        catch: (error) => error as NodeJS.ErrnoException,
      }).pipe(
        Effect.catch((error) =>
          error.code === 'EAGAIN' ? Effect.succeed(-1) : error.code === 'EOF' ? Effect.succeed(0) : Effect.die(error),
        ),
      );

    const stdin = Effect.gen(function* reading() {
      const chunks: Buffer[] = [];
      const buf = Buffer.alloc(65536);
      for (;;) {
        const n = yield* readChunk(buf);
        if (n < 0) continue;
        if (n === 0) break;
        chunks.push(Buffer.from(buf.subarray(0, n)));
      }
      return Buffer.concat(chunks).toString('utf8');
    });

    const prompt = (question: string): Effect.Effect<string> =>
      Effect.sync(() => {
        process.stderr.write(question);
        Bun.spawnSync(['stty', '-echo'], { stdin: 'inherit' });
        try {
          const line: string[] = [];
          const one = Buffer.alloc(1);
          while (readSync(0, one, 0, 1, null) === 1 && one[0] !== 10) line.push(one.toString('utf8'));
          return line.join('');
        } finally {
          Bun.spawnSync(['stty', 'echo'], { stdin: 'inherit' });
          process.stderr.write('\n');
        }
      });

    return { isatty: Effect.sync(() => process.stdin.isTTY), stdin, prompt };
  }

  static layer: Layer.Layer<SecretsInputService> = Layer.sync(SecretsInputService, () => SecretsInputService.make());
}
