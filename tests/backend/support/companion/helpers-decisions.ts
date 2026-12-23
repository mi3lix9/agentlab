// Helpers from conftest.py the decisions/errands suites use (errand, to_alex, agent_sends, receipts), for the lead to
// merge into the harness.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spyOn } from 'bun:test';
import { chat, useSlack } from '#backend/src/features/channels/index.ts';
import { outbox } from '#backend/src/features/outbox/index.ts';
import {
  machine,
  newTask,
  settled,
  tasking as tasks,
  type Json,
  type Task,
} from '#backend/src/features/tasks/index.ts';
import { ROUTE } from './env.ts';
import { slack } from './harness.ts';
import { outboxTick } from './outbox-pass.ts';

// The Slack transport for the Slack-only features (main.ts does this at start; the harness doesn't yet).
useSlack(slack);

// The agent writes send.json (these items, or `raw` as the whole file) and the outbox takes it; -> the box.
export async function agentSends(task: Task, items: unknown[], raw?: unknown): Promise<string> {
  const box = join(outbox.outboxFolder(), task.outbox);
  mkdirSync(box, { recursive: true });
  writeFileSync(join(box, 'send.json'), JSON.stringify(raw !== undefined ? raw : items));
  await outboxTick(task);
  await settled();
  return box;
}

// What the agent reads back: outbox/<task>/receipts.json.
export function receipts(box: string): unknown {
  return JSON.parse(readFileSync(join(box, 'receipts.json'), 'utf8'));
}

export interface Errand {
  task: Task;
  box: string;
  followed: string[]; // the follow-ups the owner's answers sent
}

// A person's name, looked up: the Slack transport fetches an unknown one in the background (Python asked at once).
export async function knowName(uid: string): Promise<string> {
  for (let i = 0; i < 50 && chat.name(uid) === uid; i++) await new Promise((resolve) => setTimeout(resolve, 1));
  return chat.name(uid);
}

// An errand for Alex waiting on the agent's turn.
export async function errand(): Promise<Errand> {
  await knowName('U_ALEX');
  const box = join(outbox.outboxFolder(), 'req-1');
  mkdirSync(box, { recursive: true });
  for (const name of readdirSync(box)) rmSync(join(box, name), { recursive: true, force: true });
  writeFileSync(join(box, 'inv.pdf'), '%PDF-1.4');
  const followed: string[] = [];
  spyOn(tasks, 'followUp').mockImplementation((_task, msg) => {
    followed.push(msg);
    return Promise.resolve();
  });
  const task = newTask('D_OWNER', '50.1', 'T1', 'Alex: invoices', 'req-1', '50.1', null, ROUTE, {
    party: machine.partyOf(null, 'U_ALEX'),
    source_ch: 'D_SAM',
    source_im: true,
    source_thread: null,
  });
  machine.openCase(task, 'errand', { ch: 'D_OWNER', ts: '50.1' });
  machine.beginTurn(task, 'colleague', 'thread');
  return { task, box, followed };
}

export function toAlex(text: string, more: Json = {}): Json {
  return { type: 'message', to: 'Alex', text, ...more };
}
