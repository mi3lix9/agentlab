// What every command shares: output (--json for agents), running commands, dry runs, atomic writes; nothing prompts.
// `Util` is the service: every method is an Effect, and everything that runs a command or touches the host goes through it.
import { readJsonLoose, writeFileAtomic } from '@agentlab/platform/files';
import { asRecord, pyDumps } from '@agentlab/platform/utils/json';
import { runProgramEffect } from '@agentlab/platform/utils/process';
import { Context, Effect, Layer } from 'effect';
import { chmodSync, chownSync, mkdirSync, readdirSync, readFileSync, statSync, type Stats } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { FAILED, Failed, Needs, NEEDS, OK, TimeoutExpired } from './errors.ts';
import { fixed, g, stamp } from './utils/format.ts';

export { gb, sizeBytes } from '@agentlab/platform/cluster';
export { errorText } from '@agentlab/platform/utils/text';
export { Failed, FAILED, Needs, NEEDS, OK, TimeoutExpired };
export { fixed, g, stamp };
export { readJsonLoose as loadJson, readText } from '@agentlab/platform/files';
export { isRecord as isObject, pyStr as str } from '@agentlab/platform/utils/json';

export type Json = Record<string, unknown>; // a parsed JSON object of no fixed shape

// The code agentctl runs from: a release folder on the host, the checkout in development.
export const REPO = resolve(import.meta.dir, '..', '..', '..', '..');
// The git checkout updates pull into; the launcher names it when it runs a release.
export const CHECKOUT = process.env['AGENTLAB_CHECKOUT'] ?? REPO;
export const AGENT_UID = 1000; // the agent user inside the image; host files it uses are owned by this uid
export const MAIN = resolve(import.meta.dir, '..', 'main.ts');
// The launcher people and units run (a sh script): it picks the Bun and the release, so a re-run goes through it.
export const LAUNCHER = resolve(CHECKOUT, 'cli', 'agentctl');
export const LOCK = '/run/agentlab-agentctl.lock'; // held by the agentctl change running now
// The env var a holder hands its child commands (a rollback's reload and apply): the pid that holds the lock, so a
// child further down than its direct child still runs under it.
export const LOCK_HOLDER_ENV = 'AGENTLAB_LOCK_HOLDER';

// This very agentctl as a command line, on this Bun and this release: for jobs that must not change code under them.
export function self(): string[] {
  return [process.execPath, MAIN];
}

export interface Change {
  change: string;
  command: string[] | null;
  done: boolean;
}

// A terminal write as it is (Output.pause when nothing draws on the terminal).
export function writeNow(write: () => void): void {
  write();
}

// With --json, messages, warnings and changes are collected and printed once as JSON at the end. quiet (steps.ts): the
// detailed messages go to `log` only, warnings still print; `pause` wraps every terminal write so a spinner never draws
// over it.
export class Output {
  json = false;
  quiet = false;
  log: string[] = [];
  pause: (write: () => void) => void = writeNow;
  warnLine: ((msg: string) => void) | null = null; // steps.ts in a terminal: a warning drawn under its step
  messages: string[] = [];
  warnings: string[] = [];
  warned = 0; // every warning said so far, however it was shown
  changes: Change[] = [];

  // Back to a fresh process's output (tests put it back after every file).
  reset(): void {
    this.json = false;
    this.quiet = false;
    this.log = [];
    this.pause = writeNow;
    this.warnLine = null;
    this.messages = [];
    this.warnings = [];
    this.warned = 0;
    this.changes = [];
  }
}

export const OUT = new Output();

export interface RunOptions {
  check?: boolean;
  capture?: boolean;
  timeout?: number; // seconds
  stdoutOnly?: boolean; // the output is the program's stdout alone (what a caller that parses it needs)
  input?: string;
  env?: Record<string, string | undefined>;
  cwd?: string;
}

export interface AsyncRunOptions extends Pick<RunOptions, 'check' | 'timeout' | 'env' | 'input'> {
  onLine?: (line: string) => void;
}

export interface Owner {
  uid: number;
  gid: number;
}

// Seconds-based time; a test replaces `now`, `monotonic` and `sleep` of the Util it hands over.
const clock = {
  now: (): number => Date.now() / 1000,
  monotonic: (): number => performance.now() / 1000,
  sleep: (seconds: number): Promise<void> => Effect.runPromise(Effect.sleep(seconds * 1000)),
};

export interface UtilApi {
  // a line of output: to the terminal, or collected (--json) or logged (quiet)
  say(...parts: unknown[]): Effect.Effect<void>;
  warn(msg: string): Effect.Effect<void>;
  // (exit code, output); fails when the command does and check is set; a missing program is exit 127
  run(cmd: string[], opts?: RunOptions): Effect.Effect<[number, string], Failed | TimeoutExpired>;
  // run, without blocking the process: for long commands that run side by side (image builds); each output line goes to
  // `onLine` while the command runs
  runAsync(cmd: string[], opts?: AsyncRunOptions): Effect.Effect<[number, string], Failed | TimeoutExpired>;
  which(program: string): Effect.Effect<string | null>;
  // text to path whole (a temporary file beside it, renamed over it), so readers never see half a file; the temporary
  // file gets its mode and owner before it holds anything
  writeAtomic(path: string, text: string, mode?: number, owner?: Owner): Effect.Effect<void>;
  // agentctl's files keep text past ASCII as it is (Python's ensure_ascii off)
  writeJson(path: string, data: unknown, indent?: number, mode?: number): Effect.Effect<void>;
  // true when the file was (re)written
  writeIfChanged(path: string, text: string, mode?: number): Effect.Effect<boolean>;
  // an edit of a file someone set up (cluster.toml: 0640 root:agentlab): written only when it changes, keeping its mode
  // and owner
  editKeeping(path: string, text: string): Effect.Effect<boolean>;
  differs(path: string, text: string): Effect.Effect<boolean>;
  chown(path: string, uid: number, gid?: number): Effect.Effect<void>;
  // a JSON object from a file, {} when missing, unreadable or not an object
  loadObject(path: string): Effect.Effect<Json>;
  loadJson(path: string): Effect.Effect<unknown>;
  readText(path: string): Effect.Effect<string | undefined>;
  exists(path: string): Effect.Effect<boolean>;
  // the names in a folder, sorted; [] when it is missing or unreadable
  list(path: string): Effect.Effect<string[]>;
  isDir(path: string): Effect.Effect<boolean>;
  isFile(path: string): Effect.Effect<boolean>;
  fileSize(path: string): Effect.Effect<number>;
  // whether a folder is a mount point (its device differs from its parent's, or it is the root)
  isMount(path: string): Effect.Effect<boolean>;
  isRoot: Effect.Effect<boolean>;
  needRoot(what: string): Effect.Effect<void, Failed>;
  // the pid the holder wrote into the lock file; 0 when there is none
  lockPid(path?: string): Effect.Effect<number>;
  // 'pid N (agentctl …), for 3h' from what the holder wrote into the lock file, or ''
  lockHolder(path?: string): Effect.Effect<string>;
  now: Effect.Effect<number>; // seconds
  monotonic: Effect.Effect<number>; // seconds
  sleep(seconds: number): Effect.Effect<void>;
}

const outputLine = (text: string): void => {
  if (OUT.json) OUT.messages.push(text.trim());
  else if (OUT.quiet) OUT.log.push(text);
  else OUT.pause(() => process.stdout.write(`${text}\n`));
};

const warnLine = (msg: string): void => {
  OUT.warned++;
  if (OUT.json) {
    OUT.warnings.push(msg);
    return;
  }
  if (OUT.quiet) OUT.log.push(`! ${msg}`);
  if (OUT.warnLine) OUT.warnLine(msg);
  else OUT.pause(() => process.stderr.write(`! ${msg}\n`));
};

const stat = (path: string): Stats | undefined => {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
};

// The folder a command starts in; a Windows program (WSL) refuses to start from most Linux folders, so it gets its own.
export const folderFor = (program: string, cwd?: string): { cwd?: string } => {
  if (cwd) return { cwd };
  return /^\/mnt\/[a-z]\//.test(program) ? { cwd: dirname(program) } : {};
};

export class Util extends Context.Service<Util, UtilApi>()('agentlab/Util') {
  static make(): UtilApi {
    // the command, run to its end here (blocking: agentctl is one step at a time); a missing program is exit 127
    const spawned = (cmd: string[], opts: RunOptions): Effect.Effect<[number, string], Failed | TimeoutExpired> =>
      Effect.suspend(() => {
        const check = opts.check ?? true;
        const capture = opts.capture ?? true;
        return Effect.try({
          try: () =>
            Bun.spawnSync(cmd, {
              stdin: opts.input === undefined ? (capture ? 'ignore' : 'inherit') : Buffer.from(opts.input),
              stdout: capture ? 'pipe' : 'inherit',
              stderr: capture ? 'pipe' : 'inherit',
              timeout: (opts.timeout ?? 600) * 1000,
              ...(opts.env ? { env: opts.env } : {}),
              ...folderFor(cmd[0] ?? '', opts.cwd),
            }),
          catch: () => undefined,
        }).pipe(
          Effect.catch(() =>
            check
              ? Effect.fail(new Failed(`${cmd[0]} is not installed (needed for: ${cmd.join(' ')})`))
              : Effect.succeed(undefined),
          ),
          Effect.flatMap((p): Effect.Effect<[number, string], Failed | TimeoutExpired> => {
            if (p === undefined) return Effect.succeed([127, `${cmd[0]}: not installed`]);
            if (p.exitedDueToTimeout) return Effect.fail(new TimeoutExpired(`${cmd.join(' ')} timed out`));
            const err = opts.stdoutOnly ? '' : (p.stderr?.toString() ?? '');
            const out = capture ? `${p.stdout?.toString() ?? ''}${err}`.trim() : '';
            const code = p.success ? 0 : p.exitCode || 1; // killed by a signal: no exit code of its own
            if (check && code) return Effect.fail(new Failed(`${cmd.join(' ')} failed (${code}): ${out.slice(-3000)}`));
            return Effect.succeed([code, out]);
          }),
        );
      });

    const runAsync = (cmd: string[], opts: AsyncRunOptions): Effect.Effect<[number, string], Failed | TimeoutExpired> =>
      Effect.gen(function* running() {
        const check = opts.check ?? true;
        const got = yield* runProgramEffect(cmd, {
          timeoutMs: (opts.timeout ?? 600) * 1000,
          ...(opts.env ? { env: opts.env } : {}),
          ...(opts.input === undefined ? {} : { stdin: opts.input }),
          ...(opts.onLine ? { onLine: opts.onLine, onStderrLine: opts.onLine } : {}),
        });
        if (got.timedOut) return yield* new TimeoutExpired(`${cmd.join(' ')} timed out`);
        if (got.missing) {
          if (check) return yield* new Failed(`${cmd[0]} is not installed (needed for: ${cmd.join(' ')})`);
          return [127, `${cmd[0]}: not installed`] as [number, string];
        }
        if (check && got.code)
          return yield* new Failed(`${cmd.join(' ')} failed (${got.code}): ${got.out.slice(-3000)}`);
        return [got.code, got.out] as [number, string];
      });

    const differs = (path: string, text: string): Effect.Effect<boolean> =>
      Effect.sync(() => {
        try {
          return readFileSync(path, 'utf8') !== text;
        } catch {
          return true;
        }
      });

    const writeAtomic = (path: string, text: string, mode = 0o644, owner?: Owner): Effect.Effect<void> =>
      Effect.sync(() => {
        mkdirSync(dirname(path), { recursive: true });
        writeFileAtomic(path, text, owner ? { mode, owner } : { mode });
        if ((statSync(path).mode & 0o7777) !== mode) chmodSync(path, mode); // the umask aside
      });

    const writeIfChanged = (path: string, text: string, mode = 0o644): Effect.Effect<boolean> =>
      Effect.gen(function* writing() {
        if (!(yield* differs(path, text))) return false;
        yield* writeAtomic(path, text, mode);
        return true;
      });

    const isRoot = Effect.sync(() => process.geteuid?.() === 0);

    return {
      say: (...parts) =>
        Effect.sync(() => {
          outputLine(parts.map((p) => (typeof p === 'string' ? p : String(p))).join(' '));
        }),
      warn: (msg) =>
        Effect.sync(() => {
          warnLine(msg);
        }),
      run: (cmd, opts = {}) => spawned(cmd, opts),
      runAsync: (cmd, opts = {}) => runAsync(cmd, opts),
      which: (program) => Effect.sync(() => Bun.which(program)),
      writeAtomic,
      writeJson: (path, data, indent, mode = 0o644) =>
        writeAtomic(path, pyDumps(data, indent === undefined ? { ascii: false } : { indent, ascii: false }), mode),
      writeIfChanged,
      editKeeping: (path, text) =>
        Effect.gen(function* editing() {
          if (!(yield* differs(path, text))) return false;
          const st = statSync(path, { throwIfNoEntry: false });
          if (!st) return yield* writeIfChanged(path, text);
          yield* writeAtomic(path, text, st.mode & 0o7777, { uid: st.uid, gid: st.gid });
          return true;
        }),
      differs,
      chown: (path, uid, gid = uid) =>
        Effect.sync(() => {
          chownSync(path, uid, gid);
        }),
      loadObject: (path) => Effect.sync(() => asRecord(readJsonLoose(path))),
      loadJson: (path) => Effect.sync(() => readJsonLoose(path)),
      readText: (path) =>
        Effect.sync(() => {
          try {
            return readFileSync(path, 'utf8');
          } catch {
            return undefined;
          }
        }),
      exists: (path) => Effect.sync(() => stat(path) !== undefined),
      list: (path) =>
        Effect.sync(() => {
          try {
            return readdirSync(path).sort();
          } catch {
            return [];
          }
        }),
      isDir: (path) => Effect.sync(() => stat(path)?.isDirectory() === true),
      isFile: (path) => Effect.sync(() => stat(path)?.isFile() === true),
      fileSize: (path) => Effect.sync(() => stat(path)?.size ?? 0),
      isMount: (path) =>
        Effect.sync(() => {
          const here = stat(path);
          const up = stat(resolve(path, '..'));
          return here?.isDirectory() === true && up !== undefined && (here.dev !== up.dev || here.ino === up.ino);
        }),
      isRoot,
      needRoot: (what) =>
        Effect.flatMap(isRoot, (root) =>
          root ? Effect.void : Effect.fail(new Failed(`${what} needs root: run it with sudo`)),
        ),
      lockPid: (path = LOCK) =>
        Effect.sync(() => {
          try {
            return Number.parseInt(readFileSync(path, 'utf8').trim().split(' ')[0] ?? '', 10) || 0;
          } catch {
            return 0;
          }
        }),
      lockHolder: (path = LOCK) =>
        Effect.sync(() => {
          let text: string;
          let age: number;
          try {
            text = readFileSync(path, 'utf8').trim();
            age = clock.now() - statSync(path).mtimeMs / 1000;
          } catch {
            return '';
          }
          if (!text) return '';
          const at = text.indexOf(' ');
          const [pid, cmd] = at < 0 ? [text, ''] : [text.slice(0, at), text.slice(at + 1)];
          return `pid ${pid} (agentctl ${cmd}), for ${(age / 3600).toFixed(1)} h`;
        }),
      now: Effect.sync(() => clock.now()),
      monotonic: Effect.sync(() => clock.monotonic()),
      sleep: (seconds) => Effect.promise(() => clock.sleep(seconds)),
    };
  }

  static layer: Layer.Layer<Util> = Layer.sync(Util, () => Util.make());
}

// Runs changes for real, or on a dry run only prints them. Reads always run: a dry run must see the real state.
export class Plan {
  readonly dry: boolean;
  private readonly util: UtilApi; // what `change` says and runs commands with

  constructor(dry: boolean, using: UtilApi = Util.make()) {
    this.dry = dry;
    this.util = using;
  }

  // The change as an Effect: recorded, said, and run (a command, or `effect`) unless this is a dry run.
  change<A = void, E = never, R = never>(
    what: string,
    cmd?: string[] | null,
    effect?: Effect.Effect<A, E, R>,
  ): Effect.Effect<A | string | undefined, E | Failed | TimeoutExpired, R> {
    const { dry, util: u } = this;
    return Effect.gen(function* changing() {
      OUT.changes.push({ change: what, command: cmd ?? null, done: !dry });
      if (dry) {
        yield* u.say(`  would ${what}${cmd ? `: ${cmd.join(' ')}` : ''}`);
        return undefined;
      }
      yield* u.say(`  ${what}`);
      if (cmd) return (yield* u.run(cmd))[1];
      return effect ? yield* effect : undefined;
    });
  }
}
