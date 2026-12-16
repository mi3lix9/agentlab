// A text of exactly `chars` characters in numbered lines: its first and last line show that nothing in between a long
// message was dropped on its way to a chat app.
export function longText(chars: number): string {
  const lines: string[] = [];
  for (let n = 0; lines.join('\n').length < chars; n++) lines.push(`line ${n} ${'word '.repeat(10)}`.trim());
  return `${lines.join('\n').slice(0, chars - 1)}.`;
}
