// usage.json keeps every time in epoch seconds (and `scan.took` in seconds): agentctl reads its budget and scan. The host
// holds them in epoch ms, converted here when the file is read and when it is written.
import type { Usage } from '@agentlab/core/host';
import { SECOND_MS } from '@agentlab/platform/utils/time';

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// `key` of `object` times `by`, when it is a number.
function scaled(object: Json, key: string, by: (n: number) => number): void {
  const value = object[key];
  if (typeof value === 'number') object[key] = by(value);
}

// A copy of the file's JSON with each of its times run through `by`.
function convertTimes(raw: unknown, by: (n: number) => number): Partial<Usage> | undefined {
  if (!isObject(raw)) return undefined;
  const out = structuredClone(raw);
  scaled(out, 'at', by);
  if (isObject(out['scan'])) {
    scaled(out['scan'], 'at', by);
    scaled(out['scan'], 'took', by);
  }
  if (isObject(out['budget'])) scaled(out['budget'], 'at', by);
  const uses: unknown[] = [out['pool']];
  for (const group of ['disks', 'people', 'units']) if (isObject(out[group])) uses.push(...Object.values(out[group]));
  for (const use of uses) if (isObject(use)) scaled(use, 'converted', by);
  if (Array.isArray(out['images']))
    for (const image of out['images']) if (isObject(image)) scaled(image, 'changed', by);
  if (isObject(out['converts']))
    for (const convert of Object.values(out['converts'])) if (isObject(convert)) scaled(convert, 'at', by);
  return out;
}

// usage.json as the host holds it (epoch ms), from what the file said.
export function usageFromFile(raw: unknown): Partial<Usage> | undefined {
  return convertTimes(raw, (seconds) => Math.round(seconds * SECOND_MS));
}

// What goes into usage.json (epoch seconds), from the host's usage in epoch ms.
export function usageToFile(usage: Partial<Usage>): Partial<Usage> {
  return convertTimes(usage, (ms) => ms / SECOND_MS) ?? {};
}
