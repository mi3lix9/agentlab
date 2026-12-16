// T3 for the e2e: its database (statev2.sqlite, the tables agentlab reads), its CLI (`t3 thread`, `t3 auth`) through
// the fake shell and its socket RPC through a fake server, all on the World's clock. A restart takes it down for a
// while; when it comes back, every run it was in the middle of shows interrupted at its start, as T3 marks them.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HOUR_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { stamp } from '@agentlab/t3/db';
import { FakeT3Db, type FakeMessage } from '#tests/support/t3/fake-db.ts';
import type { Exec, ExecOptions } from '#backend/src/core/shell.ts';
import { fakeT3Mcp, type FakeMcp } from './agent.ts';
import type { World } from './world.ts';

const DOWN = 'T3 server is not running';
const CUT_MS = 5 * SECOND_MS; // how long a restart that cut a call keeps T3 down

export type Said = FakeMessage;

export class T3Sim {
  readonly mcp: FakeMcp;
  private readonly db: FakeT3Db;
  private readonly now: () => number;
  private readonly runtime: string;
  private readonly w: World;
  private downUntil = 0; // epoch ms, 0: up
  private cutNext = false; // the next write lands, then T3 restarts before it answers
  private n = 0;
  stops = 0;

  constructor(w: World) {
    this.w = w;
    this.now = () => w.nowMs();
    this.db = new FakeT3Db(w.ctx.paths.t3Db);
    this.runtime = join(w.ctx.paths.t3Home, 'userdata', 'server-runtime.json');
    this.started(this.now() - HOUR_MS);
    this.mcp = fakeT3Mcp({
      'message.dispatch': (args) => this.dispatched(args),
      'thread.stop': (args) => this.stopped(String(args['threadId'])),
    });
    w.ctx.env = { ...w.ctx.env, t3Mcp: this.mcp.url };
    w.ctx.sh.answer = (argv, opts) => this.cli(argv, opts);
  }

  close(): void {
    this.mcp.stop();
    this.db.close();
  }

  // Time passes for the world, and T3 comes back from a restart when its time is up.
  async pass(seconds: number): Promise<void> {
    for (let left = seconds; left > 0; left -= 5) {
      await this.w.later(`${Math.min(left, 5)} seconds`);
      this.isDown();
    }
  }

  // T3 goes down for `downS`, then comes back with the runs it was in shown interrupted.
  async restart(downS: number): Promise<void> {
    this.downUntil = this.now() + downS * SECOND_MS;
    await this.pass(downS);
  }

  // The next chat start or message lands, and T3 restarts before it answers: the call fails, T3 is back soon after.
  restartDuringNextWrite(): void {
    this.cutNext = true;
  }

  get cutDone(): boolean {
    return !this.cutNext;
  }

  // The chat's running turn ends: it hands `name` over (the World writes the file) and finishes.
  finish(thread: string): void {
    const at = stamp(this.now());
    const going = this.db.going(thread);
    if (!going) this.run(thread, 'completed', at);
    else this.db.complete(going, at);
    this.db.say(thread, 'assistant', 'Done.', `m${(this.n += 1)}`, at);
  }

  threads(): string[] {
    return this.db.threads();
  }

  said(thread?: string): Said[] {
    return this.db.said().filter((m) => !thread || m.thread === thread);
  }

  running(thread: string): boolean {
    return this.db.going(thread) !== '';
  }

  private started(at: number): void {
    mkdirSync(dirname(this.runtime), { recursive: true });
    writeFileSync(this.runtime, JSON.stringify({ startedAt: stamp(at), serverVersion: 'dev/sim' }));
  }

  // Whether T3 is down; once its restart is over, it is up again with the runs it was in shown interrupted.
  private isDown(): boolean {
    if (!this.downUntil || this.now() < this.downUntil) return this.downUntil > 0;
    this.db.interrupt(stamp(this.downUntil));
    this.started(this.downUntil);
    this.downUntil = 0;
    return false;
  }

  // A write T3 takes; when a restart was set to cut it, it lands and the call still fails.
  private write<T>(work: () => T): T | Error {
    if (this.isDown()) return new Error(DOWN);
    const done = work();
    if (!this.cutNext) return done;
    this.cutNext = false;
    this.downUntil = this.now() + CUT_MS;
    return new Error(`T3 closed the connection (1006): ${DOWN}`);
  }

  private run(thread: string, status: string, ended: string | null, message = ''): void {
    this.db.addRun(`r${(this.n += 1)}`, thread, status, stamp(this.now()), ended, message);
  }

  // A message into the chat: it joins the turn that runs, or starts one.
  private message(thread: string, text: string, id: string): void {
    this.db.say(thread, 'user', text, id, stamp(this.now()));
    if (!this.running(thread)) this.run(thread, 'running', null, id);
  }

  private dispatched(args: Record<string, unknown>): unknown {
    return this.write(() => {
      const id = String(args['messageId']);
      if (!this.db.hasMessage(id)) this.message(String(args['threadId']), String(args['text']), id); // T3's receipts take a command once
      return { sequence: this.n };
    });
  }

  private stopped(thread: string): unknown {
    if (this.isDown()) return new Error(DOWN);
    this.stops += 1;
    this.db.interrupt(stamp(this.now()), thread);
    return { sequence: this.n };
  }

  private cli(argv: string[], opts: ExecOptions): Exec {
    const [, group, verb] = argv;
    const fail = (why: string): Exec => ({ code: 1, stdout: JSON.stringify({ error: why }), stderr: why });
    if (group === 'auth') {
      if (this.isDown()) return { code: 1, stdout: '', stderr: DOWN };
      return {
        code: 0,
        stdout: verb === 'session' ? JSON.stringify({ token: 't0k', sessionId: 's1' }) : '',
        stderr: '',
      };
    }
    if (group !== 'thread') return { code: 0, stdout: '', stderr: '' };
    const text = String(opts.input ?? '');
    const args = argv.slice(3);
    if (verb === 'start') {
      const title = args[args.indexOf('--title') + 1] ?? '';
      const project = args.at(-2) ?? '';
      const done = this.write(() => {
        const thread = `t${this.threads().length + 1}`;
        this.db.startThread(thread, project, title, stamp(this.now()));
        this.message(thread, text, `m${(this.n += 1)}`);
        return thread;
      });
      return done instanceof Error
        ? fail(done.message)
        : { code: 0, stdout: JSON.stringify({ threadId: done }), stderr: '' };
    }
    if (verb === 'send') {
      const done = this.write(() => {
        this.message(args.at(-2) ?? '', text, `m${(this.n += 1)}`);
      });
      return done instanceof Error ? fail(done.message) : { code: 0, stdout: '{}', stderr: '' };
    }
    return fail(`no t3 thread ${verb ?? ''}`);
  }
}
