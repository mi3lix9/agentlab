// What an agent asks the host about its public URLs ([public]): `agentlab expose` writes
// ~/.agentlab/expose/<id>.json; the host's watcher reads it, checks it for this agent (the one whose disk it is on:
// a request names no agent), acts, removes it and answers in ~/.agentlab/results/<id>.json.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '@agentlab/files';
import { z } from 'zod';
import { MAX_REQUEST_BYTES, REQUEST_ID } from './index.ts';

export const EXPOSE_DIR = '.agentlab/expose'; // under the agent's home

const base = z.object({
  id: z.string().regex(REQUEST_ID),
  name: z.string().min(1).max(64), // checked in full by the host (@agentlab/cluster's checkExpose)
  at: z.number(),
});

export const ExposeRequest = z.discriminatedUnion('action', [
  base.extend({
    action: z.literal('expose'),
    port: z.number().int(),
    path: z.string().max(100).optional(),
  }),
  base.extend({ action: z.literal('unexpose') }),
]);
export type ExposeRequest = z.infer<typeof ExposeRequest>;

export const ExposeResult = z.object({
  id: z.string().regex(REQUEST_ID),
  action: z.string(),
  name: z.string(),
  ok: z.boolean(),
  message: z.string(),
  url: z.string().optional(),
  at: z.number(),
});
export type ExposeResult = z.infer<typeof ExposeResult>;

// The agent's side, renamed into place so the watcher never reads half.
export function writeExposeRequest(home: string, request: ExposeRequest): string {
  const checked = ExposeRequest.parse(request);
  const dir = join(home, EXPOSE_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${checked.id}.json`);
  writeFileAtomic(path, JSON.stringify(checked), { mode: 0o600 });
  return path;
}

export type ParsedExpose = { ok: true; request: ExposeRequest } | { ok: false; id: string | undefined; why: string };

// The host's side: a file's name and bytes -> the request, or why not.
export function parseExposeRequest(fileName: string, bytes: Uint8Array): ParsedExpose {
  const id = fileName.endsWith('.json') ? fileName.slice(0, -5) : '';
  if (!REQUEST_ID.test(id)) return { ok: false, id: undefined, why: `not a request file: ${fileName}` };
  if (bytes.byteLength > MAX_REQUEST_BYTES) return { ok: false, id, why: 'the request is too large' };
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return { ok: false, id, why: 'the request is not JSON' };
  }
  const parsed = ExposeRequest.safeParse(json);
  if (!parsed.success) return { ok: false, id, why: z.prettifyError(parsed.error) };
  if (parsed.data.id !== id) return { ok: false, id, why: 'the request id does not match its file name' };
  return { ok: true, request: parsed.data };
}
