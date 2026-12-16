// What a tool is given: its argument schemas and how the arguments are read.
import { asString } from '@agentlab/platform/utils/json';
import { Effect } from 'effect';
import { z } from 'zod';
import { McpRefused } from '@/features/docket-mcp/errors.ts';
import { PRIORITY_NAMES } from './view.ts';

export type Args = Record<string, unknown>;

export const ISSUE = z.string().describe('An identifier (ENG-12) or id');
export const BOARD = z.string().optional().describe('A board key (ENG); without it, each of your boards');
export const PRIORITY = z
  .union([z.number().int().min(0).max(4), z.enum(PRIORITY_NAMES)])
  .describe('0 none, 1 urgent, 2 high, 3 medium, 4 low (or the word)');
export const FIELDS = {
  title: z.string().optional(),
  description: z.string().optional().describe('Markdown'),
  priority: PRIORITY.optional(),
  labels: z.array(z.string()).optional().describe('Replaces the labels (list_labels)'),
  assignee: z
    .string()
    .optional()
    .describe("'me', a person's @handle, an agent id, an agent's @companion (list_members), or '' for nobody"),
  estimate: z.number().int().nullable().optional().describe("Points on the board's scale (list_boards), or null"),
  due: z.string().optional().describe("YYYY-MM-DD, or ''"),
  project: z.string().optional().describe("A project's name (list_projects), or ''"),
};
export const FILTERS = {
  board: z.string().optional(),
  status: z.string().optional().describe('A status name, or a type: backlog, unstarted, started, completed, canceled'),
  label: z.string().optional(),
  project: z.string().optional(),
  cycle: z.string().optional().describe("A cycle's number or name, or 'current'"),
  priority: PRIORITY.optional(),
  blocked: z.boolean().optional().describe('true: only those waiting on an open blocker; false: none'),
  closed: z.boolean().optional().describe('true: only closed; false or left out: only open (unless status says)'),
  parent: ISSUE.optional().describe('Only the sub-issues of this one'),
  updated_since: z.string().optional().describe('A date or time, or a duration back from now (-P7D)'),
  query: z.string().optional().describe('Text in the identifier, title or description'),
  order_by: z.enum(['updated', 'created', 'priority']).optional().describe('Newest first; priority: urgent first'),
  limit: z.number().int().min(1).max(100).optional().describe('Default 25'),
  cursor: z.string().optional().describe("The last answer's next_cursor"),
};

export function str(args: Args, key: string): string {
  return asString(args[key]).trim();
}

export function num(args: Args, key: string, fallback: number, max: number): number {
  const v = args[key];
  return Math.max(1, Math.min(typeof v === 'number' ? Math.floor(v) : fallback, max));
}

export function cursorOf(args: Args): Effect.Effect<number, McpRefused> {
  const raw = str(args, 'cursor');
  if (!raw) return Effect.succeed(0);
  if (!/^\d+$/.test(raw)) return Effect.fail(new McpRefused({ message: 'That cursor is not one Docket gave.' }));
  return Effect.succeed(Number(raw));
}

export function priorityOf(value: unknown): Effect.Effect<number | undefined, McpRefused> {
  if (value === undefined) return Effect.succeed(undefined);
  if (typeof value === 'number') return Effect.succeed(value);
  const at = (PRIORITY_NAMES as readonly string[]).indexOf(typeof value === 'string' ? value.toLowerCase() : '');
  if (at < 0) {
    return Effect.fail(new McpRefused({ message: 'A priority is 0 to 4, or none, urgent, high, medium, low.' }));
  }
  return Effect.succeed(at);
}
