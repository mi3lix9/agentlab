// A watch is for after production: only the production environment counts. Each check is told to filter on it; what it
// hands back from another environment anyway is dropped here, before it becomes a hit or moves a claim.
import type { CheckOut, ProductionTag } from './spec.ts';

// Environment names no production is called, for a source whose production is not tagged.
const NOT_PRODUCTION =
  /(^|[^a-z])(local|localhost|dev|develop|development|test|testing|qa|stage|staging|preview|pr|review|sandbox|ci)([^a-z]|$)/i;

// Whether events of `environment`, read from `source`, are not production. Where the source tags production the event
// must carry that tag (none at all is not production). Where nothing tags it, only a name that is plainly another
// environment is dropped, and an unknown environment stays.
export function notProduction(environment: string, source: string, tags: ProductionTag[]): boolean {
  const env = environment.trim().toLowerCase();
  const values = tags.filter((t) => t.value && (!source || t.source === source)).map((t) => t.value.toLowerCase());
  if (!env) return Boolean(source) && values.length > 0;
  if (values.length) return !values.includes(env);
  return NOT_PRODUCTION.test(env);
}

export interface Skipped {
  broke: number;
  claims: number;
}

// A check's answer without what came from another environment than production.
export function onlyProduction(out: CheckOut, tags: ProductionTag[]): { out: CheckOut; skipped: Skipped } {
  const kept = <T extends { environment: string; source: string }>(items: T[]) =>
    items.filter((i) => !notProduction(i.environment, i.source, tags));
  const claims = kept(out.claims);
  const broke = kept(out.broke);
  return {
    out: { ...out, claims, broke },
    skipped: {
      broke: out.broke.length - broke.length,
      claims: out.claims.length - claims.length,
    },
  };
}

// The line a check's log gets for what was skipped, '' when nothing was.
export function skippedWords(s: Skipped): string {
  const parts = [
    s.broke && `${s.broke} ${s.broke === 1 ? 'issue' : 'issues'}`,
    s.claims && `${s.claims} claim ${s.claims === 1 ? 'verdict' : 'verdicts'}`,
  ].filter(Boolean);
  return parts.length ? `skipped ${parts.join(' and ')} from non-production environments` : '';
}

// How a prompt says where production is: each source's field and value, and where its release shows.
export function tagLines(tags: ProductionTag[]): string[] {
  return tags.map((t) => {
    const release = t.release ? `; its release: ${t.release}` : '';
    return t.value
      ? `- ${t.source}: ${t.field || 'environment'} = ${JSON.stringify(t.value)}${release}`
      : `- ${t.source}: production is not tagged${release}`;
  });
}
