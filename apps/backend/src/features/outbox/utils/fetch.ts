// A {"type": "fetch"} item: a file the agent found by search or history (its id or link), saved into its own outbox folder
// so it can read it and attach it to a message. Only in a task the owner started, and only a file of a conversation the
// owner is in (the chat app checks that). The answer for each is in outbox/<task>/fetched.json.
import { join } from 'node:path';
import { isRecord, pyStr as str } from '@agentlab/platform/utils/json';
import { writeFileAtomic } from '@agentlab/platform/files';
import { fileText } from '@/core/files.ts';
import { chat } from '@/features/channels/index.ts';
import { machine, type Task } from '@/features/tasks/index.ts';
import { log } from './host.ts';

export interface Fetched {
  id: string; // the agent's own label for the request, else the file it asked for
  file: string; // what the agent asked for
  state: 'fetched' | 'refused';
  name: string; // the file's name in the outbox folder when fetched
  why: string; // why it was refused
}

const MAX_KEPT = 50;

function answered(box: string): Fetched[] {
  try {
    const rows: unknown = JSON.parse(fileText(join(box, 'fetched.json')));
    return Array.isArray(rows) ? (rows.filter(isRecord) as unknown as Fetched[]) : [];
  } catch {
    return [];
  }
}

export async function fetchFor(task: Task, box: string, raw: Record<string, unknown>): Promise<void> {
  const file = str(raw['file']).trim().slice(0, 500);
  const row: Fetched = {
    id: str(raw['id']).trim().slice(0, 80) || file,
    file,
    state: 'refused',
    name: '',
    why: '',
  };
  if (!file) {
    row.why = '"file" is missing: the file id (F…) or its link from the search or history result';
  } else if (machine.party(task).kind !== 'owner') {
    row.why = "only a task the owner started may fetch their files; this one is someone else's";
  } else {
    const [path, why] = await chat.fetchRef(task.channel, file, join('outbox', task.outbox));
    if (path) {
      row.state = 'fetched';
      row.name = path.split('/').at(-1) ?? '';
    } else row.why = why;
  }
  log.info('outbox fetch', row.state, row.why);
  writeFileAtomic(join(box, 'fetched.json'), JSON.stringify([...answered(box), row].slice(-MAX_KEPT), null, 1));
}
