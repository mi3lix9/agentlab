// A second writer of the events log, as agentctl is: argv is the folder and how many events to write.
import { appendLine } from '@agentlab/platform/files';
import { join } from 'node:path';

const [dir, count] = [process.argv[2] ?? '', Number(process.argv[3])];
for (let seq = 0; seq < count; seq++)
  appendLine(
    join(dir, 'events.jsonl'),
    JSON.stringify({ at: seq, kind: 'storage', title: String(seq), detail: '', ok: true }),
  );
