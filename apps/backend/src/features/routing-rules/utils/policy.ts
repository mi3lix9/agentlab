// What the owner's choices mean: each saved rule read as the companion reads it (the policy of @agentlab/core/policy),
// and a rule to save checked the same way.
import * as policy from '@agentlab/core/policy';
import { randomBytes } from 'node:crypto';
import { text } from '@/core/utils/shapes.ts';
import type { Json, RuleRow } from '@/features/routing-rules/repository.ts';

export interface Broken {
  id: string;
  note: string;
  why: string; // why the companion leaves it out
}

export interface Routing {
  notices: Record<policy.NoticeKind, string>; // every kind: 'origin', 'home' or one of its apps
  rules: policy.Rule[]; // in order
  broken: Broken[];
}

// Where each kind of notice goes, as the companion reads it (unset, or an app it no longer runs, is where the work
// started); then the rules in order, checked as the companion checks them, those it would leave out apart with why.
export function routingOf(raw: Record<string, string>, stored: readonly RuleRow[], apps: readonly string[]): Routing {
  const out: Routing = { notices: policy.prefs(raw, apps), rules: [], broken: [] };
  for (const row of stored) {
    const [r, why] = policy.rule(ruleInput(row), apps);
    if (r) out.rules.push(r);
    else out.broken.push({ id: text(row.id), note: text(row.note), why: why.join('; ') });
  }
  return out;
}

function ruleInput(row: RuleRow): Json {
  return {
    id: row.id,
    position: row.position,
    enabled: row.enabled,
    match: row.match,
    action: row.action,
    note: row.note,
  };
}

// The row to add (or to replace the one with raw's id), or why the policy refuses it.
export function ruleToSave(
  stored: readonly RuleRow[],
  raw: Json,
  apps: readonly string[],
): { row: RuleRow; isNew: boolean } | string {
  const old = stored.find((r) => r.id === raw['id']);
  if (!old && stored.length >= policy.MAX_RULES) return `That is ${policy.MAX_RULES} rules already: delete one first.`;
  const id = old?.id ?? randomBytes(8).toString('hex');
  const [r, why] = policy.rule({ ...raw, id, position: old?.position ?? stored.length }, apps);
  if (!r) return `Not saved: ${why.join('; ')}.`;
  const row = {
    id,
    position: r.position,
    enabled: r.enabled,
    match: { ...r.match },
    action: { ...r.action },
    note: r.note,
  };
  return { row, isNew: !old };
}

// The rules' ids with `id` moved one place up (step -1) or down (+1); at either end it stays. Undefined: it is gone.
export function moved(ids: readonly string[], id: string, step: number): string[] | undefined {
  const at = ids.indexOf(id);
  if (at < 0) return undefined;
  const to = Math.max(0, Math.min(ids.length - 1, at + (step > 0 ? 1 : -1)));
  const next = [...ids];
  next.splice(to, 0, ...next.splice(at, 1));
  return next;
}

// Why this notice kind to this destination is refused, or ''.
export function noticeRefusal(apps: readonly string[], display: string, kind: string, dest: string): string {
  if (!(policy.KINDS as readonly string[]).includes(kind)) return 'That is not a kind of notice.';
  if (![policy.ORIGIN, policy.HOME, ...apps].includes(dest)) return `${display} is not on that app.`;
  return '';
}

// Why these instructions are refused for this scope ('companion': everywhere, or one app's), or ''.
export function instructionsRefusal(apps: readonly string[], display: string, scope: string, text: string): string {
  if (scope !== 'companion' && !apps.includes(scope)) return `${display} is not on that app.`;
  if (text.length > policy.MAX_TEXT) return `That is longer than ${policy.MAX_TEXT} characters.`;
  return '';
}
