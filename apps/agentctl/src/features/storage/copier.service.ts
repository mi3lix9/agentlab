// The rsync process a conversion copies with, which the job watches while it runs.
import { Context, Effect, Layer } from 'effect';
import type { CopyProcess } from './utils/convert.ts';

export interface StorageCopier {
  // starts the copy `cmd`
  copy(cmd: string[]): Effect.Effect<CopyProcess>;
}

export class StorageCopierService extends Context.Service<StorageCopierService, StorageCopier>()(
  'agentlab/storage/StorageCopierService',
) {
  static make(): StorageCopier {
    return {
      copy: (cmd) =>
        Effect.sync(() => {
          const proc = Bun.spawn(cmd, { stdout: 'pipe', stderr: 'pipe' });
          return {
            exited: proc.exited,
            kill: () => {
              proc.kill('SIGKILL');
            },
            lines: async (onLine) => {
              let rest = '';
              const decoder = new TextDecoder();
              for await (const chunk of proc.stdout) {
                const parts = (rest + decoder.decode(chunk, { stream: true })).split(/[\r\n]/);
                rest = parts.pop() ?? '';
                for (const part of parts) onLine(part);
              }
              if (rest) onLine(rest);
            },
            errors: async () => (await new Response(proc.stderr).text()).split('\n').slice(-10).join('\n'),
          } satisfies CopyProcess;
        }),
    };
  }

  static layer: Layer.Layer<StorageCopierService> = Layer.sync(StorageCopierService, () => StorageCopierService.make());
}
