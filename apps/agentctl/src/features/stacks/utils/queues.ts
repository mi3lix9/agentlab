// The stacks' queues as agentctl sees them: one command at a time over a queue's unix socket (backups ask each for a
// snapshot), and the host queue's jobs for `status`. The talking is queues.service.ts; this is the protocol.
export const HOST_QUEUE_SOCKET = '/run/agentlab/queue.sock';
export const HOST_QUEUE = 'host';

// A Valkey user to run a command as, on a queue whose default user may only ping (a person's channels queue).
export interface Auth {
  user: string;
  password: string;
}

// RESP for one command.
export function encode(args: string[]): string {
  return `*${args.length}\r\n${args.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join('')}`;
}

// One reply: a simple string, an error, an integer or a bulk string; null for a nil reply or one not complete yet.
export function decode(text: string): { value: string | number | null; error?: string } | null {
  const end = text.indexOf('\r\n');
  if (end < 0) return null;
  const head = text.slice(1, end);
  switch (text.charAt(0)) {
    case '+':
      return { value: head };
    case '-':
      return { value: null, error: head };
    case ':':
      return { value: Number(head) };
    case '$': {
      const n = Number(head);
      if (n < 0) return { value: null };
      if (text.length < end + 2 + n + 2) return null;
      return { value: text.slice(end + 2, end + 2 + n) };
    }
    default:
      return { value: null, error: `unexpected reply ${text.slice(0, 40)}` };
  }
}
