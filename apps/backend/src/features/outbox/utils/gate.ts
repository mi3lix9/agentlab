// What the agent may hand over in its outbox: the item types and "to" words outbox.ts accepts (the briefs feature describes
// the same values to the agent), and which files may leave: only files in its outbox folder, of an allowed type, under the
// size cap.
import { basename, extname, join, sep } from 'node:path';
import { OUTBOX_FILE_MAX, OUTBOX_FILE_MAX_MB, OUTBOX_FILE_TYPES } from '@agentlab/platform/chat/limits';
import { pathExists, realPathOf, statOf } from '@/core/files.ts';

export const ITEM_TYPES = [
  'message',
  'edit',
  'delete',
  'approval',
  'withdraw',
  'credential',
  'poll_change',
  'review',
  'escalate',
  'no_action',
  'fetch',
];
export const TYPE_ALIASES: Readonly<Record<string, string>> = {
  reply: 'message',
  post: 'message',
  send: 'message',
  dm: 'message',
  remove: 'delete',
  unsend: 'delete',
};

const words = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim();
const QUOTE_MIN = 8; // characters: a shorter quote has to be the whole message ("yes", "send it")

// Is `asked` (an item's "asked") the owner's own words, quoted from what they `typed` in T3?
export function quotes(typed: string, asked: unknown): boolean {
  const quote = typeof asked === 'string' ? words(asked) : '';
  const said = words(typed);
  return quote !== '' && (quote === said || (quote.length >= QUOTE_MIN && ` ${said} `.includes(` ${quote} `)));
}

// Why an item written in a turn the owner typed in T3 waits for them.
export const NOT_ASKED =
  'the owner wrote to you in T3, so your answer is your last words there, not a message to others: this waits for their' +
  ' yes in their private chat. Only when their message tells you to send, post, edit or delete it, add "asked": "<their' +
  ' exact words that say so>" and it goes at once';
export const THREAD_WORDS = ['thread', 'here', 'this thread', 'the thread'];
export const EXAMPLE = '{"type": "message", "to": "thread", "text": "..."}';
export const TO_HELP =
  '"to" is the person\'s name, id, @mention or email address, or "#channel". "owner" posts only to the owner,' +
  ' privately, and never reaches anyone else; "thread" posts in this task\'s own thread, which everyone who reads it' +
  ' reads: to message someone else, write their name, id or @mention as "to"; "on" names the chat app they are on (slack, whatsapp, telegram or discord) when it is not' +
  ' this one';

// [one of ITEM_TYPES, ''] for an item's "type", or ['', how to fix it].
export function itemType(raw: Record<string, unknown>): [string, string] {
  const said = (
    typeof raw['type'] === 'string'
      ? raw['type']
      : raw['type'] === undefined || raw['type'] === null
        ? ''
        : JSON.stringify(raw['type'])
  )
    .trim()
    .toLowerCase()
    .replaceAll('-', '_');
  const kind = TYPE_ALIASES[said] ?? said;
  if (ITEM_TYPES.includes(kind)) return [kind, ''];
  const wrapped = Object.values(raw).some(
    (v) => Array.isArray(v) && v.length > 0 && typeof v[0] === 'object' && v[0] !== null && !Array.isArray(v[0]),
  );
  if (!said && wrapped) {
    return [
      '',
      'send.json holds the items themselves (one object, or a JSON list of them), each with its own "type",' +
        ` not wrapped in an object like {"messages": [...]}. Example: [${EXAMPLE}]`,
    ];
  }
  const what = said ? `"type" "${said}" is unknown` : '"type" is missing';
  return ['', `${what}: every item names one of ${ITEM_TYPES.join(', ')}. Example: ${EXAMPLE}`];
}

export const TYPES = OUTBOX_FILE_TYPES;

// [path, ''] for a file the agent put in `box` that may leave, else ['', why not].
export function one(box: string, name: string): [string, string] {
  const candidate = join(box, basename(String(name)));
  if (!pathExists(candidate) || !pathExists(box)) return ['', 'missing'];
  const p = realPathOf(candidate);
  if (!p.startsWith(realPathOf(box) + sep) || !statOf(p).file) return ['', 'missing'];
  if (!TYPES.has(extname(p).toLowerCase())) return ['', 'file type not allowed'];
  if (statOf(p).size > OUTBOX_FILE_MAX) return ['', `over ${OUTBOX_FILE_MAX_MB} MB`];
  return [p, ''];
}

// [ok paths, refused reasons] for the file `names` the agent put in `box`.
export function files(box: string, names: readonly string[]): [string[], string[]] {
  const checked = names.map((n) => [basename(String(n)), ...one(box, n)] as const);
  return [
    checked.filter(([, p]) => p).map(([, p]) => p),
    checked.filter(([, p]) => !p).map(([n, , why]) => `${n} (${why})`),
  ];
}
