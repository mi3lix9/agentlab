// A number from a query string, or `fallback` when it is not one.
import { asString } from '@agentlab/platform/utils/json';

export function int(v: unknown, fallback: number): number {
  const n = Number.parseInt(asString(v), 10);
  return Number.isNaN(n) ? fallback : n;
}
