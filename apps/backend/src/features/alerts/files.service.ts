// What the alert sensors read from files: the host's memory and pressure, the cgroups' stalls, the new lines of the
// autoheal script's log and the tail of the watchdog's (utils/alerts.ts turns the text into readings).
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Context, Effect, Layer } from 'effect';
import {
  balloonOf,
  hungCountOf,
  hungInLog,
  isAgentlab,
  statOf,
  type DProc,
  type StallSample,
} from '@agentlab/core/stall-rules';
import {
  avg10,
  bytesOf,
  CGROUP_DEPTH,
  limitedOf,
  MEMORY_FILES,
  memoryOf,
  restartsOf,
  TAIL_BYTES,
  type Limited,
  type MemoryFiles,
  type MemorySample,
  type Restart,
  type Stall,
} from './utils/alerts.ts';

export interface AlertsFiles {
  // the host's memory and pressure; null when /proc/meminfo can't be read
  readonly memory: Effect.Effect<MemorySample | null>;
  // what says the server itself stalls, as of `at`; null when it is not looked for or /proc can't be read
  readonly stall: (at: number) => Effect.Effect<StallSample | null>;
  // every leaf cgroup's stall: a parent's memory.pressure already counts its children's
  readonly stalls: Effect.Effect<Stall[]>;
  // new lines of the autoheal script's log since `offset`; the offset to read from next time
  readonly restarts: (path: string, offset: number) => Effect.Effect<[Restart[], number]>;
  // the last bytes of a file, null when it can't be read
  readonly tail: (path: string, bytes?: number) => Effect.Effect<string | null>;
}

export class AlertsFilesService extends Context.Service<AlertsFilesService, AlertsFiles>()(
  'agentlab/alerts/AlertsFilesService',
) {
  static make(files: MemoryFiles = MEMORY_FILES): AlertsFiles {
    const readText = (path: string): string | null => {
      try {
        return readFileSync(path, 'utf8');
      } catch {
        return null;
      }
    };

    const readStalls = (root: string): Stall[] => {
      const out: Stall[] = [];
      const walk = (path: string, above: Limited | null, depth: number): void => {
        const dir = join(root, path);
        let children: string[];
        try {
          children = readdirSync(dir, { withFileTypes: true })
            .filter((d) => d.isDirectory())
            .map((d) => d.name);
        } catch {
          return;
        }
        const own = path
          ? limitedOf(
              path,
              bytesOf(readText(join(dir, 'memory.current'))),
              () => bytesOf(readText(join(dir, 'memory.max'))),
              () => bytesOf(readText(join(dir, 'memory.high'))),
            )
          : null;
        const cap = own ?? above;
        if (children.length && depth < CGROUP_DEPTH) {
          for (const c of children) walk(path ? `${path}/${c}` : c, cap, depth + 1);
          return;
        }
        const psi = path ? readText(join(dir, 'memory.pressure')) : null;
        if (psi !== null) out.push({ path, some: avg10(psi, 'some'), full: avg10(psi, 'full'), cap });
      };
      walk('', null, 0);
      return out;
    };

    const newRestarts = (path: string, offset: number): [Restart[], number] => {
      let size: number;
      try {
        size = statSync(path).size;
      } catch {
        return [[], 0];
      }
      const from = size < offset ? 0 : offset; // the log was trimmed or replaced
      if (size === from) return [[], from];
      const fd = openSync(path, 'r');
      const buf = Buffer.alloc(size - from);
      try {
        readSync(fd, buf, 0, buf.length, from);
      } finally {
        closeSync(fd);
      }
      const [restarts, used] = restartsOf(buf.toString('utf8'));
      return [restarts, from + used];
    };

    const tail = (path: string, bytes: number): string | null => {
      try {
        const size = statSync(path).size;
        const fd = openSync(path, 'r');
        try {
          const len = Math.min(size, bytes);
          const buf = Buffer.alloc(len);
          readSync(fd, buf, 0, len, size - len);
          return buf.toString('utf8');
        } finally {
          closeSync(fd);
        }
      } catch {
        return null;
      }
    };

    // The end of the kernel log; null when it can't be read.
    const dmesg = Effect.sync(() => {
      const got = Bun.spawnSync(['dmesg'], { timeout: 5000, stdout: 'pipe', stderr: 'ignore' });
      return got.success ? got.stdout.toString().split('\n').slice(-400).join('\n') : null;
    });

    // Processes of agentlab's in D, the balloon, the hung-task count and the pressure of memory and I/O, now.
    const sampleStall = (at: number, log: string | null): StallSample | null => {
      const s = files.stall;
      if (!s) return null;
      const dstate: DProc[] = [];
      let names: string[] = [];
      try {
        names = readdirSync(s.proc).filter((n) => /^\d+$/.test(n));
      } catch {
        return null;
      }
      for (const pid of names) {
        const stat = statOf(readText(join(s.proc, pid, 'stat')) ?? '');
        if (stat?.state !== 'D') continue;
        const cgroup = readText(join(s.proc, pid, 'cgroup')) ?? '';
        if (!isAgentlab(cgroup)) continue;
        const wchan = (readText(join(s.proc, pid, 'wchan')) ?? '').trim();
        dstate.push({
          key: `${pid}:${stat.start}`,
          pid: Number(pid),
          comm: stat.comm,
          wchan: wchan === '0' ? '' : wchan,
          cgroup,
        });
      }
      const counted = hungCountOf(readText(s.hungCount));
      return {
        at,
        memoryFull: avg10(readText(join(s.proc, 'pressure', 'memory')) ?? '', 'full'),
        ioFull: avg10(readText(join(s.proc, 'pressure', 'io')) ?? '', 'full'),
        hungTasks: counted ?? hungInLog(log),
        dstate,
        balloon: balloonOf(readText(join(s.proc, 'vmstat')) ?? ''),
      };
    };

    return {
      stall: (at) =>
        Effect.gen(function* sampling() {
          const s = files.stall;
          if (!s) return null;
          // a kernel with no hung-task counter: its log says it
          const counts = hungCountOf(readText(s.hungCount)) !== null;
          const log = counts ? null : s.kernelLog ? s.kernelLog() : yield* dmesg;
          return sampleStall(at, log);
        }),
      memory: Effect.sync(() => memoryOf(readText(files.meminfo), readText(files.pressure) ?? '')),
      stalls: Effect.sync(() => readStalls(files.cgroup)),
      restarts: (path, offset) => Effect.sync(() => newRestarts(path, offset)),
      tail: (path, bytes = TAIL_BYTES) => Effect.sync(() => tail(path, bytes)),
    };
  }

  // Over the host's own files, or those a test points it at.
  static layer(files: MemoryFiles = MEMORY_FILES): Layer.Layer<AlertsFilesService> {
    return Layer.succeed(AlertsFilesService, AlertsFilesService.of(AlertsFilesService.make(files)));
  }
}
