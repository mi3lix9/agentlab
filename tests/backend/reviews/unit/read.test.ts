// What is left of a readable message once its PR links and Slack's "Sent using" footer are taken out.
import { expect, test } from 'bun:test';
import { rest } from '#backend/src/features/reviews/utils/read.ts';

const LINK = 'github.com/org/app/pull/7084 (https://github.com/org/app/pull/7084)';

// the footer in each form readable() can leave a mention in (its id with the name or alone)
const FOOTERS = [
  '*Sent using* <@U0EXAMPLE1>',
  '*Sent using* @Claude (U0EXAMPLE1)',
  '*Sent using* @Claude Code (U0EXAMPLE1)',
  'Sent using Claude Code (U0EXAMPLE1)',
  'Sent using Sam Lee (U0EXAMPLE1)',
  '*Sent using* (U0EXAMPLE1)',
  '*Sent using* @Claude',
  '*Sent using* Claude Code MCP',
];

test.each(FOOTERS)('the footer %p goes whole, leaving nothing of the message but its link', (footer) => {
  expect(rest(`${LINK} ${footer}`)).toBe('');
  expect(rest(`${footer}\n${LINK}`)).toBe('');
});

test('words around the link and the footer stay', () => {
  expect(rest(`please look at the copy in ${LINK} *Sent using* @Claude (U0EXAMPLE1)`)).toBe(
    'please look at the copy in',
  );
  expect(rest(`${LINK} Sent using Claude, can you fix the failing test?`)).toBe(', can you fix the failing test?');
});
