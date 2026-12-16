// The shared companion code running with the WhatsApp transport alone (tests_whatsapp/conftest.py): COMPANION_TEST_APPS is
// fixed when config.ts first loads, so this folder runs in a `bun test --isolate` of its own (suites.test.ts):
//   COMPANION_TEST_APPS=whatsapp bun test --isolate ./tests/companion/app/integration/.whatsapp
// Events go through the transport's handleEvent (the webhook's path after its signature check) into routing and the
// real shared modules; only GOWA (platform's chat/whatsapp/fake.ts), T3 and GitHub are faked. Every GOWA request is recorded.
import './apps.ts';
import { fresh, setSettings, t3Quiet } from '#tests/backend/support/companion/harness.ts';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spyOn } from 'bun:test';
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import type { WhatsappLink } from '@agentlab/platform/companion';
import { chat } from '#backend/src/features/channels/index.ts';
import { WhatsappTransport } from '@agentlab/platform/chat/whatsapp/transport';
import { ROOT, config } from '#tests/backend/support/companion/env.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import {
  machine,
  settled,
  state,
  tasking as tasks,
  type Json,
  type Outcome,
  type Task,
} from '#backend/src/features/tasks/index.ts';
import { FakeGOWA, SECRET, event, payload } from '@agentlab/platform/chat/whatsapp/fake';
import { signature } from '@agentlab/platform/chat/whatsapp/format';
import { snapshot } from '#tests/backend/support/companion/helpers-tasks.ts';
import { agentSends } from '#tests/backend/support/companion/helpers-decisions.ts';
import { channelContext } from '#backend/src/features/channels/utils/companion-context.ts';

export { agentSends } from '#tests/backend/support/companion/helpers-decisions.ts';
export { snapshot } from '#tests/backend/support/companion/helpers-tasks.ts';
export { COMPANION_DIR, setSettings } from '#tests/backend/support/companion/harness.ts';

writeFileSync(
  join(ROOT, 'secrets', 'whatsapp-gowa.env'),
  `APP_BASIC_AUTH=companion:${'a'.repeat(32)}\nWHATSAPP_WEBHOOK_SECRET=${SECRET}\n`,
);

export const gowa = new FakeGOWA();
export const wa = new WhatsappTransport(channelContext('whatsapp'), { fetcher: gowa.fetch, sleep: async () => {} });
export const links: (WhatsappLink | null)[] = []; // what it wrote for the hub's link card
if (config.KEYS.includes('whatsapp')) chat.use('whatsapp', wa);

// A fake GOWA with the owner's phone linked, a clean transport and clean bot state (the gowa fixture).
export async function freshWa(): Promise<FakeGOWA> {
  await fresh();
  gowa.reset();
  wa.reset();
  wa.linkForMs = 5 * MINUTE_MS;
  wa.linkPollMs = 0;
  wa.schedule = (_ms, fn, arg) => gowa.due.push([fn, arg]);
  wa.sleep = async () => {};
  // a test's own stand-ins for these, put back
  for (const [owner, name] of [
    [config, 'feature'],
    [wa, 'bare'],
    [wa, 'refresh'],
  ] as const) {
    const fn: unknown = (owner as Record<string, unknown>)[name];
    if (typeof fn === 'function' && 'mockRestore' in fn) (fn as { mockRestore(): void }).mockRestore();
  }
  config.learnOwner('whatsapp', '');
  config.COMP.storeDelete(Object.keys(config.COMP.storeAll()).filter((k) => k.startsWith('wa:')));
  spyOn(config.COMP, 'whatsappLink').mockImplementation((link) => {
    links.push(link);
  });
  setSettings({});
  await wa.connect();
  gowa.calls = [];
  links.length = 0;
  return gowa;
}

export interface Agent {
  started: [project: string, title: string, message: string][];
  sent: [thread: string, message: string][];
}

// A fake T3: idle chats that record what the bot starts and sends.
export function agent(): Agent {
  const log: Agent = { started: [], sent: [] };
  spyOn(t3, 'agentUp').mockResolvedValue(true);
  spyOn(t3, 'release').mockResolvedValue({ ok: true });
  t3Quiet();
  spyOn(t3, 'send').mockImplementation((tid: string, msg: string) => {
    log.sent.push([tid, msg]);
    return Promise.resolve({ ok: true });
  });
  spyOn(t3, 'startThread').mockImplementation((project: string, title: string, msg: string) => {
    log.started.push([project, title, msg]);
    return Promise.resolve([`T_${log.started.length}`, '']);
  });
  return log;
}

// Any event's payload as the webhook hands it on.
export async function hear(p: Json, kind = 'message'): Promise<void> {
  await wa.handleEvent(event(kind, p));
  await settled();
}

// The owner writes a message (in their self chat unless `chat`); -> its payload.
export async function say(text: string, opts: Parameters<typeof payload>[1] = {}): Promise<Json> {
  const p = payload(text, opts);
  await hear(p);
  return p;
}

// The agent's turn ends after it sent `answer` through its outbox (the one way it reaches the chat).
export async function finish(task: Task, answer: string, sentTo?: string): Promise<void> {
  const party = machine.party(task);
  const to = sentTo ?? (party.kind === 'owner' ? 'thread' : chat.name(party.user));
  await agentSends(task, [{ type: 'message', to, text: answer }]);
  spyOn(t3, 'snapshot').mockImplementation(snapshot('completed', answer));
  task.quiet_since = 1;
  task.workers_said = 0;
  await tasks.tick(task);
  await settled();
}

export function onlyTask(): [string, Task] {
  const all = Object.entries(state.tasks);
  if (all.length !== 1) throw new Error(`${all.length} tasks, not one`);
  return all[0] as [string, Task];
}

export function ended(task: Task, outcome: Outcome = 'answered'): void {
  machine.endTurn(task, outcome);
}

// What reached a chat: ['react', emoji], ['send', words] or ['edit', words], signature off (test_access.in_their_chat).
export function inTheirChat(chatId: string): [string, string][] {
  return gowa.sends(chatId).map(([path, b]) => {
    const kind =
      path === '/send/message'
        ? 'send'
        : path.endsWith('/reaction')
          ? 'react'
          : path.endsWith('/update')
            ? 'edit'
            : path;
    const text = typeof b['message'] === 'string' ? b['message'] : '';
    const unsigned = text.startsWith(signature('Leafy')) ? text.slice(signature('Leafy').length) : text;
    return [kind, kind === 'react' ? String(b['emoji']) : unsigned];
  });
}

export const STATUS = /^(Thinking…|Working on it…|Still working… \(\d+ min\)|Done\.)$/;

// The /send/message bodies, optionally to one chat.
export function messages(chatId?: string): Json[] {
  return gowa
    .sends(chatId)
    .filter(([p]) => p === '/send/message')
    .map(([, b]) => b);
}
