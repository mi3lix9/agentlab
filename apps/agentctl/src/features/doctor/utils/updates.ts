// What the last update says as checks.
import type { Fact } from './fact.ts';

// The parts of state/update.json a check reads.
export interface LastUpdate {
  at?: string;
  scheduled?: boolean;
  result?: string;
  error?: string;
  commit?: string;
  rolled_back_to?: string;
  agents_deferred?: string[];
}

// The 'updates' note when nightly self-updates are off, then the last update's check (none when it never ran).
export function updateFacts(mode: string, last: LastUpdate): Fact[] {
  const facts: Fact[] = [];
  if (mode !== 'daily') {
    facts.push([
      'updates',
      true,
      'nightly self-update is off ([updates] agentlab = "off"); `agentctl update` works by hand',
    ]);
  }
  if (!Object.keys(last).length) return facts;
  if (last.result === 'failed') {
    facts.push([
      'update-last',
      false,
      `the last update (${last.at ?? '?'}) failed: ${last.error ?? ''}`,
      'fix the cause, then `agentctl update`',
      last.scheduled ? 'warning' : 'info',
    ]);
  } else if (last.result === 'rolled_back' || last.result === 'held') {
    facts.push([
      'update-last',
      false,
      last.result === 'rolled_back'
        ? `the last update (${last.at ?? '?'}) came up unhealthy and went back to ${last.rolled_back_to ?? 'the last good release'}: ${last.error ?? ''}`
        : `the last update (${last.at ?? '?'}) found its release held back after a rollback; it waits for a newer commit`,
      'fix the cause and push it; the next update deploys the new commit',
      'warning',
    ]);
  } else if (last.result === 'postponed') {
    facts.push([
      'update-last',
      false,
      `the last update (${last.at ?? '?'}) was postponed: ${last.error ?? 'heavy work was running'}`,
      'it runs again on its next schedule, or `agentctl update` once the heavy work is done',
      'info',
    ]);
  } else if (last.agents_deferred?.length) {
    facts.push([
      'update-last',
      false,
      `the last update (${last.at ?? '?'}) left ${last.agents_deferred.join(', ')} for later: busy all window`,
      'it goes on the next update, or `agentctl apply --force` now (interrupts the running turn)',
      'info',
    ]);
  } else {
    facts.push(['update-last', true, `last update ${last.at ?? '?'}: ${last.commit ?? ''} ok`]);
  }
  return facts;
}
