// Reading the Cloudflare API's JSON, and comparing and printing it as the messages always did.
import { isObject, type Json } from '@/core/util.ts';
import { pyDumps } from '@agentlab/platform/utils/json';

export function obj(v: unknown): Json {
  return isObject(v) ? v : {};
}

export function objs(v: unknown): Json[] {
  return Array.isArray(v) ? v.filter(isObject) : [];
}

export function s(v: unknown): string {
  return typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v);
}

// Python's repr of a list of errors (Cloudflare's), as messages have always shown them.
export function pyRepr(v: unknown): string {
  if (v === null || v === undefined) return 'None';
  if (typeof v === 'string') return `'${v}'`;
  if (typeof v === 'boolean') return v ? 'True' : 'False';
  if (typeof v === 'number') return String(v);
  if (Array.isArray(v)) return `[${v.map(pyRepr).join(', ')}]`;
  return `{${Object.entries(v)
    .map(([k, x]) => `'${k}': ${pyRepr(x)}`)
    .join(', ')}}`;
}

export function sortedJson(v: unknown): string {
  return pyDumps(v, { sortKeys: true });
}

// The include and require rules of an Access policy, each as a sorted list of their JSON.
export function rules(policy: Json): string[][] {
  return ['include', 'require'].map((k) => objs(policy[k]).map(sortedJson).sort());
}

// One of `destinations` in words: "10.207.0.2/32 port 80", "agents.example.com port 443".
export function destinationText(destination: string): string {
  const d = obj(JSON.parse(destination));
  const target = s(d['cidr'] ?? d['hostname'] ?? d['uri']);
  return d['port_range'] ? `${target} port ${s(d['port_range'])}` : target;
}

// An Access application's destinations as sorted JSON: the fields agentlab sets, without the empty ones (what
// Cloudflare adds besides, like a protocol or network id, is not compared).
export function destinations(app: Json): string[] {
  return objs(app['destinations'])
    .map((d) =>
      Object.fromEntries(
        Object.entries(d).filter(
          ([k, v]) =>
            ['type', 'uri', 'hostname', 'cidr', 'port_range'].includes(k) && v !== null && v !== undefined && v !== '',
        ),
      ),
    )
    .map(sortedJson)
    .sort();
}

export function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// An Access application that has a destination on port 443.
export function hasPort443(app: Json | undefined): boolean {
  return objs(app?.['destinations']).some((d) => d['port_range'] === '443');
}

// The hostnames of an Access application's destinations on port 443.
export function covered443(app: Json | undefined): Set<string> {
  return new Set(
    objs(app?.['destinations'])
      .filter((d) => d['port_range'] === '443')
      .map((d) => s(d['hostname'])),
  );
}

// A string list of the API, sorted (anything else is empty).
export function sortedStrings(v: unknown): string[] {
  return Array.isArray(v) ? (v as unknown[]).map(s).sort() : [];
}

// The host of a URL, '' when it is none.
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}
