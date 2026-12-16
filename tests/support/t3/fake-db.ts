// A writable T3 database for tests that stand in for T3 itself: the tables agentlab reads, written as T3 writes them.
import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const DDL = `
create table projection_projects (project_id text primary key, title text, workspace_root text, deleted_at text);
create table orchestration_v2_projection_threads (thread_id text primary key, project_id text, title text,
  runtime_mode text, created_at text, updated_at text, deleted_at text, payload_json text not null);
create table orchestration_v2_projection_runs (run_id text primary key, thread_id text not null, status text,
  requested_at text, completed_at text, payload_json text);
create table orchestration_v2_projection_messages (message_id text primary key, thread_id text not null, run_id text,
  role text, streaming integer, created_at text, payload_json text not null);
create table orchestration_v2_projection_runtime_requests (runtime_request_id text primary key, thread_id text not null,
  kind text, status text, created_at text, payload_json text not null);
create table orchestration_v2_projection_turn_items (turn_item_id text primary key, thread_id text not null,
  run_id text, ordinal integer, type text, status text, payload_json text not null);
`;

export interface FakeMessage {
  id: string;
  thread: string;
  text: string;
  by: string;
}

// Times are T3's ISO stamps (`stamp`); ids are the caller's.
export class FakeT3Db {
  private readonly db: Database;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.run('pragma journal_mode = wal');
    this.db.run(DDL);
  }

  close(): void {
    this.db.close();
  }

  // parent: the chat that started it (a worker's lead)
  startThread(thread: string, project: string, title: string, at: string, parent = ''): void {
    const payload = parent ? { createdBy: 'agent', lineage: { parentThreadId: parent } } : { createdBy: 'agent' };
    this.db.run(
      'insert into orchestration_v2_projection_threads (thread_id, project_id, title, runtime_mode, created_at, updated_at, payload_json) values (?, ?, ?, ?, ?, ?, ?)',
      [thread, project, title, 'full-access', at, at, JSON.stringify(payload)],
    );
  }

  // a chat the owner started in T3 itself
  startOwnChat(thread: string, project: string, title: string, at: string): void {
    this.db.run(
      'insert into orchestration_v2_projection_threads (thread_id, project_id, title, runtime_mode, created_at, updated_at, payload_json) values (?, ?, ?, ?, ?, ?, ?)',
      [thread, project, title, 'full-access', at, at, JSON.stringify({ createdBy: 'user' })],
    );
  }

  // fields merged into the chat's payload (worktreePath, archivedAt, ...)
  patchThread(thread: string, fields: Record<string, unknown>): void {
    this.db.run(
      'update orchestration_v2_projection_threads set payload_json = json_patch(payload_json, ?) where thread_id = ?',
      [JSON.stringify(fields), thread],
    );
  }

  threads(): string[] {
    return this.db
      .query<{ id: string }, []>(
        'select thread_id as id from orchestration_v2_projection_threads order by created_at, thread_id',
      )
      .all()
      .map((r) => r.id);
  }

  addRun(id: string, thread: string, status: string, at: string, ended: string | null, message = ''): void {
    this.db.run('insert into orchestration_v2_projection_runs values (?, ?, ?, ?, ?, ?)', [
      id,
      thread,
      status,
      at,
      ended,
      JSON.stringify(message ? { userMessageId: message } : {}),
    ]);
  }

  // The run going in the chat ('' : none).
  going(thread: string): string {
    return (
      this.db
        .query<{ id: string }, [string]>(
          "select run_id as id from orchestration_v2_projection_runs where thread_id = ? and status in ('queued', 'running')",
        )
        .get(thread)?.id ?? ''
    );
  }

  complete(run: string, at: string): void {
    this.db.run("update orchestration_v2_projection_runs set status = 'completed', completed_at = ? where run_id = ?", [
      at,
      run,
    ]);
  }

  // Every unfinished run (of one chat, or of all) shows interrupted at `at`.
  interrupt(at: string, thread?: string): void {
    if (thread === undefined) {
      this.db.run(
        "update orchestration_v2_projection_runs set status = 'interrupted', completed_at = ? where completed_at is null",
        [at],
      );
      return;
    }
    this.db.run(
      "update orchestration_v2_projection_runs set status = 'interrupted', completed_at = ? where thread_id = ? and completed_at is null",
      [at, thread],
    );
  }

  say(thread: string, role: string, text: string, id: string, at: string, by = 'agent'): void {
    this.db.run('insert into orchestration_v2_projection_messages values (?, ?, null, ?, 0, ?, ?)', [
      id,
      thread,
      role,
      at,
      JSON.stringify({ text, createdBy: by }),
    ]);
    this.db.run('update orchestration_v2_projection_threads set updated_at = ? where thread_id = ?', [at, thread]);
  }

  hasMessage(id: string): boolean {
    return this.db.query('select 1 from orchestration_v2_projection_messages where message_id = ?').get(id) !== null;
  }

  // What was typed into the chats (role user), oldest first.
  said(): FakeMessage[] {
    return this.db
      .query<{ id: string; thread: string; payload: string }, []>(
        "select message_id as id, thread_id as thread, payload_json as payload from orchestration_v2_projection_messages where role = 'user' order by created_at, rowid",
      )
      .all()
      .map((r) => {
        const p = JSON.parse(r.payload) as { text?: string; createdBy?: string };
        return { id: r.id, thread: r.thread, text: p.text ?? '', by: p.createdBy ?? '' };
      });
  }
}
