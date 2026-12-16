// Edits to cluster.toml as text, so the admin's comments and layout survive.
const HEADER = /^\s*\[(\[)?\s*([A-Za-z0-9_.-]+)\s*\]\]?\s*(#.*)?$/;
const KEY = /^\s*([A-Za-z0-9_-]+)\s*=/;

type Head = [index: number, name: string, array: boolean];

function headers(lines: string[]): Head[] {
  const out: Head[] = [];
  lines.forEach((line, i) => {
    const m = HEADER.exec(line);
    if (m) out.push([i, m[2] ?? '', Boolean(m[1])]);
  });
  return out;
}

// End (exclusive) of the block at `start`, without the comments and blank lines just above the next header
function blockEnd(lines: string[], start: number, heads: Head[], name = ''): number {
  let end = heads.find(([i, n, array]) => i > start && (array || !n.startsWith(`${name}.`)))?.[0] ?? lines.length;
  while (end > start + 1 && (!(lines[end - 1] ?? '').trim() || (lines[end - 1] ?? '').trimStart().startsWith('#'))) {
    end--;
  }
  return end;
}

function blocks(lines: string[], name: string): [number, number][] {
  const heads = headers(lines);
  return heads.filter(([, n, array]) => n === name && array).map(([i]) => [i, blockEnd(lines, i, heads, name)]);
}

function value(lines: string[], start: number, end: number, key: string): string | null {
  for (const line of lines.slice(start + 1, end)) {
    const m = KEY.exec(line);
    if (m?.[1] === key) {
      return (line.split('=').slice(1).join('=').split('#')[0] ?? '').trim().replace(/^["']+|["']+$/g, '');
    }
  }
  return null;
}

function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function join(lines: string[]): string {
  return `${lines.join('\n')}\n`;
}

export function addAgent(
  text: string,
  agentId: string,
  owner: string,
  extra: Record<string, string | number> = {},
  publish: Record<string, number> = {},
): string {
  const lines = splitLines(text);
  const block = [
    '[[agents]]',
    `id = ${JSON.stringify(agentId)}`,
    `owner = ${JSON.stringify(owner)}`,
    ...Object.entries(extra).map(([k, v]) => `${k} = ${JSON.stringify(v)}`),
  ];
  if (Object.keys(publish).length) {
    block.push('', '[agents.publish]', ...Object.entries(publish).map(([k, v]) => `${k} = ${v}`));
  }
  const existing = blocks(lines, 'agents');
  const last = existing.at(-1);
  if (last) lines.splice(last[1], 0, '', ...block);
  else lines.push('', ...block);
  return join(lines);
}

// The text without that agent's [[agents]] block; throws when there is none.
export function removeAgent(text: string, agentId: string): string {
  const lines = splitLines(text);
  for (const [start, end] of blocks(lines, 'agents')) {
    if (value(lines, start, end, 'id') === agentId) {
      const first = start > 0 && !(lines[start - 1] ?? '').trim() ? start - 1 : start;
      lines.splice(first, end - first);
      return join(lines);
    }
  }
  throw new Error(`no [[agents]] block with id = "${agentId}"`);
}

// Set `key = value` in that agent's [[agents]] block, or drop the key when value is null.
export function setAgentKey(text: string, agentId: string, key: string, val: string | number | null): string {
  const lines = splitLines(text);
  for (const [start, last] of blocks(lines, 'agents')) {
    if (value(lines, start, last, 'id') !== agentId) continue;
    // the agent's own keys end where its first sub-table ([agents.publish]) begins, before the lines just above it
    let end = headers(lines).find(([i]) => i > start && i < last)?.[0] ?? last;
    while (end > start + 1 && (!(lines[end - 1] ?? '').trim() || (lines[end - 1] ?? '').trimStart().startsWith('#'))) {
      end--;
    }
    let at: number | undefined;
    for (let i = start + 1; i < end; i++) {
      if (KEY.exec(lines[i] ?? '')?.[1] === key) {
        at = i;
        break;
      }
    }
    if (val === null) {
      if (at !== undefined) lines.splice(at, 1);
    } else if (at !== undefined) {
      lines[at] = `${key} = ${JSON.stringify(val)}${comment(afterEquals(lines[at] ?? ''))}`;
    } else {
      lines.splice(end, 0, `${key} = ${JSON.stringify(val)}`);
    }
    return join(lines);
  }
  throw new Error(`no [[agents]] block with id = "${agentId}"`);
}

function afterEquals(line: string): string {
  return line.slice(line.indexOf('=') + 1);
}

// The trailing `   # ...` of a value, with its spacing; a '#' inside a quoted string is not a comment.
function comment(rest: string): string {
  const v = rest.trimStart();
  let tail = v;
  if (v.startsWith('"') || v.startsWith("'")) {
    const m = (v.startsWith('"') ? /^"(?:[^"\\]|\\.)*"/ : /^'[^']*'/).exec(v);
    tail = m ? v.slice(m[0].length) : '';
  }
  const hash = tail.indexOf('#');
  if (hash < 0) return '';
  const before = tail.slice(0, hash);
  return ' '.repeat(Math.max(before.length - before.trimEnd().length, 1)) + tail.slice(hash);
}

// Set `key = value` in [section], adding the key or section when missing; keeps a trailing comment.
export function setKey(text: string, section: string, key: string, val: unknown): string {
  const lines = splitLines(text);
  const encoded = JSON.stringify(val);
  const heads = headers(lines);
  const head = heads.find(([, n, array]) => n === section && !array)?.[0];
  if (head === undefined) {
    lines.push('', `[${section}]`, `${key} = ${encoded}`);
    return join(lines);
  }
  const end = heads.find(([i]) => i > head)?.[0] ?? lines.length;
  for (let i = head + 1; i < end; i++) {
    if (KEY.exec(lines[i] ?? '')?.[1] === key) {
      lines[i] = `${key} = ${encoded}${comment(afterEquals(lines[i] ?? ''))}`;
      return join(lines);
    }
  }
  lines.splice(head + 1, 0, `${key} = ${encoded}`);
  return join(lines);
}
