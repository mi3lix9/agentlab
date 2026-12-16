// The most one file may weigh going out through the outbox or coming in to an agent over a chat app.
export const OUTBOX_FILE_MAX = 50 * 1024 * 1024;
export const OUTBOX_FILE_MAX_MB = OUTBOX_FILE_MAX / 1024 / 1024;

// A name that is only a phone number, or a hidden one: the agent reads "a contact with no saved name" instead.
const NUMBER_NAME = /^\+?[\d\s()-]{6,}(?:@[\w.]+)?$|^a hidden number$/;
export const NO_NAME = 'a contact with no saved name';
export const agentName = (name: string): string => (NUMBER_NAME.test(name) ? NO_NAME : name);

// The file types the outbox lets leave (what the agent is told it may send).
export const OUTBOX_FILE_TYPES: ReadonlySet<string> = new Set([
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.mp4',
  '.mov',
  '.webm',
  '.csv',
  '.xlsx',
  '.xls',
  '.docx',
  '.doc',
  '.txt',
  '.md',
  '.zip',
]);
