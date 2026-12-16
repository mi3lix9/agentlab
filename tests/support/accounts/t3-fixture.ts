// Tests: T3's chats table as T3 makes it, with the chats a test describes.
import { Database } from 'bun:sqlite';

export interface FixtureThread {
  id: string;
  updated: string;
  deleted: string | null;
  createdBy: string;
  worktree?: string; // the checkout the chat works in
}

export function writeThreads(path: string, threads: FixtureThread[]): void {
  const db = new Database(path, { create: true });
  try {
    db.run(`create table orchestration_v2_projection_threads (thread_id text primary key, project_id text, title text,
      runtime_mode text, created_at text, updated_at text, deleted_at text, payload_json text not null)`);
    const add = db.prepare(
      'insert into orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, deleted_at, payload_json) values (?, ?, ?, ?, ?, ?)',
    );
    for (const t of threads)
      add.run(
        t.id,
        'p',
        t.id,
        t.updated,
        t.deleted,
        JSON.stringify({ createdBy: t.createdBy, ...(t.worktree ? { worktreePath: t.worktree } : {}) }),
      );
  } finally {
    db.close();
  }
}

export interface FixtureRun {
  id: string;
  thread: string;
  status: string;
  requested: string;
  completed: string | null;
}

// T3's runs table with the runs a test describes (again: their statuses changed), and worker chats of a lead chat.
export function writeRuns(path: string, runs: FixtureRun[], workers: [string, string][] = []): void {
  const db = new Database(path, { create: true });
  try {
    db.run(`create table if not exists orchestration_v2_projection_runs (run_id text primary key, thread_id text not null,
      status text, requested_at text, completed_at text)`);
    db.run(`create table if not exists orchestration_v2_projection_turn_items (turn_item_id text primary key,
      thread_id text not null, run_id text, ordinal integer, type text, status text, payload_json text not null)`);
    const add = db.prepare('insert or replace into orchestration_v2_projection_runs values (?, ?, ?, ?, ?)');
    for (const r of runs) add.run(r.id, r.thread, r.status, r.requested, r.completed);
    const worker = db.prepare(
      "insert into orchestration_v2_projection_threads (thread_id, project_id, title, payload_json) values (?, 'p', ?, ?)",
    );
    for (const [id, lead] of workers) worker.run(id, id, JSON.stringify({ lineage: { parentThreadId: lead } }));
  } finally {
    db.close();
  }
}

// T3's messages table with the messages a test describes: [thread, created, text].
export function writeMessages(path: string, messages: [string, string, string?][]): void {
  const db = new Database(path, { create: true });
  try {
    db.run(`create table if not exists orchestration_v2_projection_messages (message_id text primary key,
      thread_id text not null, run_id text, role text, streaming integer, created_at text, payload_json text not null)`);
    const add = db.prepare(
      "insert into orchestration_v2_projection_messages values (?, ?, null, 'assistant', 0, ?, ?)",
    );
    for (const [i, [thread, created, text]] of messages.entries())
      add.run(`m${i}`, thread, created, JSON.stringify(text === undefined ? {} : { text }));
  } finally {
    db.close();
  }
}

export interface FixtureRequest {
  id: string;
  thread: string;
  kind: string;
  status: string;
}

export interface FixtureItem {
  id: string;
  thread: string;
  run: string;
  type: string;
  status: string;
  payload: Record<string, unknown>;
}

// T3's approvals a chat waits on (or answered) and its turns' steps, as a test describes them.
export function writeTurns(path: string, requests: FixtureRequest[], items: FixtureItem[]): void {
  const db = new Database(path, { create: true });
  try {
    db.run(`create table if not exists orchestration_v2_projection_runtime_requests (runtime_request_id text primary key,
      thread_id text not null, kind text, status text, created_at text, payload_json text not null)`);
    db.run(`create table if not exists orchestration_v2_projection_turn_items (turn_item_id text primary key,
      thread_id text not null, run_id text, ordinal integer, type text, status text, payload_json text not null)`);
    const request = db.prepare(
      "insert into orchestration_v2_projection_runtime_requests values (?, ?, ?, ?, null, '{}')",
    );
    for (const r of requests) request.run(r.id, r.thread, r.kind, r.status);
    const item = db.prepare('insert into orchestration_v2_projection_turn_items values (?, ?, ?, ?, ?, ?, ?)');
    for (const [i, t] of items.entries())
      item.run(t.id, t.thread, t.run, i, t.type, t.status, JSON.stringify(t.payload));
  } finally {
    db.close();
  }
}

// Each chat's runtime mode, on a chats table writeThreads made.
export function writeModes(path: string, modes: [string, string][]): void {
  const db = new Database(path);
  try {
    const set = db.prepare('update orchestration_v2_projection_threads set runtime_mode = ? where thread_id = ?');
    for (const [thread, mode] of modes) set.run(mode, thread);
  } finally {
    db.close();
  }
}

export interface FixtureProject {
  id: string;
  root: string;
  deleted?: boolean;
  ended?: string; // when a chat turn in it last ended
}

// T3's projects, each with a chat whose last turn ended at `ended` (written again: the newest turn moved on).
export function writeProjects(path: string, projects: FixtureProject[]): void {
  const db = new Database(path, { create: true });
  try {
    db.run(`create table if not exists projection_projects (project_id text primary key, title text,
      workspace_root text, deleted_at text)`);
    db.run(`create table if not exists orchestration_v2_projection_threads (thread_id text primary key, project_id text,
      title text, runtime_mode text, created_at text, updated_at text, deleted_at text, payload_json text not null)`);
    db.run(`create table if not exists orchestration_v2_projection_runs (run_id text primary key,
      thread_id text not null, status text, requested_at text, completed_at text)`);
    const project = db.prepare('insert or replace into projection_projects values (?, ?, ?, ?)');
    const thread = db.prepare(
      "insert or replace into orchestration_v2_projection_threads (thread_id, project_id, title, payload_json) values (?, ?, 't', '{}')",
    );
    const run = db.prepare(
      "insert or replace into orchestration_v2_projection_runs values (?, ?, 'completed', null, ?)",
    );
    for (const p of projects) {
      project.run(p.id, p.id, p.root, p.deleted ? '2026-01-01T00:00:00Z' : null);
      if (!p.ended) continue;
      thread.run(`t-${p.id}`, p.id);
      run.run(`r-${p.id}-${p.ended}`, `t-${p.id}`, p.ended);
    }
  } finally {
    db.close();
  }
}
