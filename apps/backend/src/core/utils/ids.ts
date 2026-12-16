// A new row's id: 16 hex characters.
export function newId(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 16);
}

// BullMQ refuses ':' in a job id.
export function safeJobId(id: string): string {
  return id.replaceAll(':', '_');
}
