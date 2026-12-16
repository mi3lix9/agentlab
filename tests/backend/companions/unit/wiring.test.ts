import { fresh, slack } from '#tests/backend/support/companion/harness.ts';
import { companionFiles, companionSource } from '#tests/backend/support/companion/source.ts';
import { beforeAll, expect, test } from 'bun:test';
import '#backend/src/entry/companion.ts'; // imports every module, as the running companion does

// a Button tuple: [action id, label, value, style] with a literal id (a template's ${...} as one example)
const BUTTON = /\[\s*(['`])([\w${}.]+)\1\s*,[^[\]]*?,\s*(?:null|'primary'|'danger')\s*,?\s*\]/g;

function buttonIds(): Set<string> {
  const found = new Set<string>();
  for (const path of companionFiles()) {
    for (const m of companionSource(path).matchAll(BUTTON)) {
      found.add((m[2] ?? '').replaceAll(/\$\{[^}]*\}/g, '0'));
    }
  }
  return found;
}

beforeAll(async () => {
  await fresh();
});

test('every button has its handler', () => {
  const ids = buttonIds();
  for (const id of ['errand_approve', 'post_send', 'inbox_decline', 'draft_post', 'poll_close', 'poll_vote_0']) {
    expect(ids).toContain(id);
  }
  const matchers = (slack?.actions ?? []).map(([m]) => m);
  for (const id of ids) {
    const handled = matchers.some((m) => (typeof m === 'string' ? m === id : new RegExp(`^(?:${m.source})$`).test(id)));
    expect(handled ? id : `${id} has no handler`).toBe(id);
  }
});
