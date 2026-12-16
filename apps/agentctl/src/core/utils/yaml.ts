// A tiny block-style YAML writer; strings that could be misread are JSON-quoted.
const PLAIN = /^[A-Za-z_./][A-Za-z0-9_./@=-]*$/;
const AMBIGUOUS = new Set(['y', 'n', 'yes', 'no', 'on', 'off', 'true', 'false', 'null', '~']);

export type Doc = Record<string, unknown>;

function scalar(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return String(v);
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return PLAIN.test(s) && !AMBIGUOUS.has(s.toLowerCase()) ? s : JSON.stringify(s);
}

function nested(v: unknown): v is Doc | unknown[] {
  return typeof v === 'object' && v !== null && (Array.isArray(v) ? v.length > 0 : Object.keys(v).length > 0);
}

function inline(v: unknown): string {
  if (Array.isArray(v)) return '[]';
  if (typeof v === 'object' && v !== null) return '{}';
  return scalar(v);
}

function lines(v: Doc | unknown[], indent: number): string[] {
  const pad = '  '.repeat(indent);
  const out: string[] = [];
  if (!Array.isArray(v)) {
    for (const [k, item] of Object.entries(v)) {
      if (item === undefined) continue;
      if (nested(item)) {
        out.push(`${pad}${scalar(k)}:`);
        out.push(...lines(item, indent + 1));
      } else {
        out.push(`${pad}${scalar(k)}: ${inline(item)}`);
      }
    }
    return out;
  }
  for (const item of v) {
    if (nested(item)) {
      const inner = lines(item, indent + 1);
      out.push(`${pad}- ${(inner[0] ?? '').trimStart()}`);
      out.push(...inner.slice(1));
    } else {
      out.push(`${pad}- ${inline(item)}`);
    }
  }
  return out;
}

export function dump(data: Doc | unknown[], header = ''): string {
  const parts = header ? header.split('\n') : [];
  if (header.endsWith('\n')) parts.pop();
  const head = parts.map((line) => (line ? `# ${line}\n` : '#\n')).join('');
  return `${head}${lines(data, 0).join('\n')}\n`;
}
