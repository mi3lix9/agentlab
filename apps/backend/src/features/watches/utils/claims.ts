// The verdict at the end of a watch, from its claims' states (claim-machine.ts) and what broke.
import type { ClaimState, Verdict } from '@agentlab/core/watch';

// Whether something new broke: a hit that is no claim's, unless triage found it wasn't this PR or was noise, or its fix
// is confirmed (`fixed`: a check after the fix reached production no longer saw it).
export function brokeBy(hits: { claim: string; fixContext: { verdict: string } | null; fixed?: boolean }[]): boolean {
  return hits.some(
    (h) => !h.claim && !h.fixed && h.fixContext?.verdict !== 'not_ours' && h.fixContext?.verdict !== 'noise',
  );
}

// The answer at the end: verified when every claim is confirmed and nothing new broke; didn't work when a claim failed
// or something it caused broke; else partly. A claim the owner set aside is left out.
export function verdictOf(claims: ClaimState[], broke: boolean): Verdict {
  if (broke || claims.includes('failing')) return 'failed';
  const counted = claims.filter((s) => s !== 'set_aside');
  if (claims.length && !counted.length) return 'partly'; // all set aside: nothing was confirmed
  return counted.every((s) => s === 'confirmed') ? 'verified' : 'partly';
}
