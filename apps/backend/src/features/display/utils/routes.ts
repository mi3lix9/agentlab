// The JSON API the web app calls: one table, each route with the display keys it needs ('{0}' is the first path group)
// and its handler. The display feature decides which of them a request may use.
import type { View } from './view.ts';

export type Method = 'GET' | 'POST';
export type Json = Record<string, unknown>;
// (view, path groups, query or body) -> the JSON answer (a POST's: the toast text, or the data it asked for), made now,
// later (a Promise) or as an Effect
export type Handler = (v: View, m: string[], input: Json) => unknown;

export interface Route {
  method: Method;
  pattern: RegExp; // the whole path
  keys: readonly string[]; // display keys it needs; none for the shell's own routes
  handler: Handler;
}

export function route(method: Method, path: string, keys: string | readonly string[] | null, handler: Handler): Route {
  return {
    method,
    pattern: new RegExp(`^${path}$`),
    keys: keys === null ? [] : typeof keys === 'string' ? [keys] : keys,
    handler,
  };
}

// The keys a route names for the agent or companion in its path: the agent or companion itself, and its owner's alone.
export const OWN = (extra: string[] = []): string[] => ['agent:{0}', 'own.{0}', ...extra];
export const COMPANION_OWN = (extra: string[] = []): string[] => ['companion:{0}', 'owncompanion.{0}', ...extra];
