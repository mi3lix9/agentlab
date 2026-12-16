// Parsed JSON of no fixed shape, read field by field; and JSON as Python's json.dumps writes it, so files and
// signatures the Python services wrote keep their bytes.

import { isRecord } from '@agentlab/core/json';

export { isRecord };

// JSON.stringify with every object's keys sorted, so equal values give equal text whatever their key order.
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    isRecord(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
}

// A 64-bit fingerprint of stableJson(value): what "has it changed since it was written" keeps instead of the text.
export function fingerprint(value: unknown): bigint {
  return BigInt(Bun.hash(stableJson(value)));
}

// an object as it is, anything else an empty one
export function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

// an array's objects, each as asRecord reads it; anything else none
export function asRecords(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(asRecord) : [];
}

// a field that must be text: a string as it is, anything else ''
export function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

// a scalar field as text (ids some apps send as numbers): a number or boolean written out, an object ''
export function asScalarString(value: unknown): string {
  if (typeof value === 'string') return value;
  return typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint' ? String(value) : '';
}

// a text or number field as trimmed text (an old job's arguments), anything else ''
export function asTrimmedScalar(value: unknown): string {
  return typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
}

// a string as it is, anything else null
export function asStringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

// Python's str() of a parsed JSON value: a string as it is, null as '', a scalar written out, anything else as JSON.
export function pyStr(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (value === null || value === undefined) return '';
  return JSON.stringify(value);
}

export interface PyDumpsOptions {
  indent?: number; // json.dumps(indent=n); none: one line with ', ' and ': '
  sortKeys?: boolean; // sort_keys=True
  ascii?: boolean; // ensure_ascii (Python's default, so true unless false): past printable ASCII as \uXXXX
}

const NOT_ASCII = /[\u007F-￿]/g; // Python escapes everything outside ' '..'~'; JSON escapes below ' ' already

function text(s: string, ascii: boolean): string {
  const quoted = JSON.stringify(s);
  return ascii ? quoted.replace(NOT_ASCII, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`) : quoted;
}

function walk(value: unknown, o: Required<PyDumpsOptions> & { pretty: boolean }, depth: number): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return text(value, o.ascii);
  if (typeof value === 'number')
    return Number.isNaN(value) ? 'NaN' : Number.isFinite(value) ? String(value) : value > 0 ? 'Infinity' : '-Infinity';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'bigint') return text(value.toString(), o.ascii); // default=str
  if (typeof value !== 'object') return 'null';
  if (value instanceof Date) return text(value.toISOString(), o.ascii); // as JSON.stringify writes one
  const inner = o.pretty ? `\n${' '.repeat(o.indent * (depth + 1))}` : '';
  const outer = o.pretty ? `\n${' '.repeat(o.indent * depth)}` : '';
  const comma = o.pretty ? ',' : ', ';
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    return `[${inner}${value.map((v: unknown) => walk(v, o, depth + 1)).join(comma + inner)}${outer}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
  if (o.sortKeys) entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length === 0) return '{}';
  const parts = entries.map(([k, v]) => `${text(k, o.ascii)}: ${walk(v, o, depth + 1)}`);
  return `{${inner}${parts.join(comma + inner)}${outer}}`;
}

export function pyDumps(value: unknown, { indent, sortKeys = false, ascii = true }: PyDumpsOptions = {}): string {
  return walk(value, { indent: indent ?? 0, sortKeys, ascii, pretty: indent !== undefined }, 0);
}
