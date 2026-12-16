// Docket's rules without Zod, so the web app can use them too: board roles, status types, priorities, identifiers,
// actor keys and uploads. docket-model.ts and docket.ts build their schemas on these.
import type { Actor } from './docket-model.ts';

export const HANDLE = /^[a-z][a-z0-9_-]{1,29}$/;
export const HANDLE_RULE = 'A handle is 2 to 30 letters, digits, - or _, starting with a letter.';
export const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
export const BOARD_KEY_MAX = 10;
export const BOARD_KEY = new RegExp(`^[A-Z][A-Z0-9]{0,${BOARD_KEY_MAX - 1}}$`);

/** What a text leaves of a handle: lowercase, spaces as '-', only [a-z0-9_-], starting with a letter, at most 30 characters. */
export function deriveHandle(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9_-]/g, '')
    .replace(/^[^a-z]+/, '')
    .slice(0, 30);
}

/** A handle as typed: trimmed, without the leading '@', lowercase (not checked against HANDLE). */
export function handleOf(text: string): string {
  return text.trim().replace(/^@+/, '').toLowerCase();
}

/** An address's name before the @, lowercase and cleaned to handle characters (maybe empty). */
export function localHandle(email: string): string {
  return (email.split('@')[0] ?? '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
}

// owner: members, settings, Linear, deleting; member: edits issues; viewer: reads and comments
export const BOARD_ROLES = ['owner', 'member', 'viewer'] as const;
export type BoardRole = (typeof BOARD_ROLES)[number];

// Whether `role` is at least `needed` (no role is none).
export function roleAtLeast(role: BoardRole | undefined, needed: BoardRole): boolean {
  return role !== undefined && BOARD_ROLES.indexOf(role) <= BOARD_ROLES.indexOf(needed);
}

// A status's type, as Linear's workflow states have them; a role sits on a status of its type.
export const STATUS_TYPES = ['backlog', 'unstarted', 'started', 'completed', 'canceled'] as const;
export type StatusType = (typeof STATUS_TYPES)[number];

// Every status of a board plays one of these roles; the pipeline moves issues by role, never by a status's name.
export const STATUS_ROLES = ['backlog', 'ready', 'working', 'review', 'done', 'canceled'] as const;
export type StatusRole = (typeof STATUS_ROLES)[number];

// The type of status each role sits on.
export const ROLE_TYPE: Record<StatusRole, StatusType> = {
  backlog: 'backlog',
  ready: 'unstarted',
  working: 'started',
  review: 'started',
  done: 'completed',
  canceled: 'canceled',
};

export type StatusProblem =
  | { kind: 'unnamed' }
  | { kind: 'color'; name: string }
  | { kind: 'role-type'; name: string; type: StatusType; role: StatusRole }
  | { kind: 'duplicate'; name: string }
  | { kind: 'role-count'; role: StatusRole };

/** The first thing wrong with a board's statuses: each named and coloured, a role only on a status of its type, names
 * unique ignoring case, each role exactly once. */
export function statusListProblem(
  rows: { name: string; type: StatusType; color: string; role?: StatusRole | null | undefined }[],
): StatusProblem | undefined {
  for (const r of rows) {
    const name = r.name.trim();
    if (!name) return { kind: 'unnamed' };
    if (!HEX_COLOR.test(r.color)) return { kind: 'color', name };
    if (r.role && ROLE_TYPE[r.role] !== r.type) return { kind: 'role-type', name, type: r.type, role: r.role };
  }
  const names = rows.map((r) => r.name.trim().toLowerCase());
  const twice = rows.find((r, i) => names.indexOf(r.name.trim().toLowerCase()) !== i);
  if (twice) return { kind: 'duplicate', name: twice.name.trim() };
  const role = STATUS_ROLES.find((role) => rows.filter((r) => r.role === role).length !== 1);
  return role ? { kind: 'role-count', role } : undefined;
}

// Statuses as Linear shows them: by type, then position within it, then name.
export function compareStatuses(
  a: { type: StatusType; position: number; name?: string },
  b: { type: StatusType; position: number; name?: string },
): number {
  return (
    STATUS_TYPES.indexOf(a.type) - STATUS_TYPES.indexOf(b.type) ||
    a.position - b.position ||
    (a.name ?? '').localeCompare(b.name ?? '')
  );
}

// Whether `typed` names the board: its key in any case, or its name in any case.
export function namesBoard(board: { key: string; name: string }, typed: string): boolean {
  const t = typed.trim().replace(/\s+/g, ' ');
  return t.toUpperCase() === board.key || t.toLowerCase() === board.name.toLowerCase();
}

// A closed issue's status: done or canceled. Agents never start it.
export const isClosedType = (type: string | undefined): boolean => type === 'completed' || type === 'canceled';

// Linear's order of priorities: urgent (1) first, no priority (0) last.
export const priorityRank = (priority: number): number => (priority === 0 ? 5 : priority);

// ENG-12: a board's key and the issue's number, as Docket writes it.
export const IDENTIFIER = /^[A-Z][A-Z0-9]{0,9}-\d{1,7}$/;
// An identifier as people type it, in any case: its key and its number.
export const TYPED_IDENTIFIER = /^([A-Za-z][A-Za-z0-9]{0,9})-(\d{1,7})$/;

// An identifier as typed (eng-12 or ENG-12) -> its board key and number; undefined when it is not one.
export function identifierOf(text: string): { key: string; number: number } | undefined {
  const m = TYPED_IDENTIFIER.exec(text.trim());
  return m ? { key: (m[1] ?? '').toUpperCase(), number: Number(m[2]) } : undefined;
}

// One string per actor, for keys and comparisons: person:<email>, agent:<id>, agent:<id>/<companion>.
export function actorKey(actor: Actor): string {
  if (actor.kind === 'person') return `person:${actor.email}`;
  return actor.companion ? `agent:${actor.agent}/${actor.companion}` : `agent:${actor.agent}`;
}

export const UPLOAD_MAX = 10 * 1024 * 1024; // bytes per uploaded file
export const LINEAR_UPLOADS = 'uploads.linear.app'; // the only host the Linear file route fetches from
export const LINEAR_FILE_PATH = '/api/docket/file'; // the Linear file route

// A Linear upload's address, strictly: https, Linear's upload host exactly, no user, no port; undefined otherwise.
export function linearUpload(raw: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.hostname !== LINEAR_UPLOADS || url.port || url.username || url.password)
    return undefined;
  return url;
}

// How a page shows an address in Markdown on a board: a Linear upload through the Linear file route, else as it is.
export function shownFileUrl(board: string, raw: string): string {
  if (!linearUpload(raw)) return raw;
  return `${LINEAR_FILE_PATH}?${new URLSearchParams({ board, url: raw }).toString()}`;
}
