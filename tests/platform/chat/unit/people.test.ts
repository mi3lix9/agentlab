// Picking one person of the people a name matches, and saying who they are when it can't.
import { expect, test } from 'bun:test';
import { describeHit, isAmbiguous, pickUser, type UserHit } from '#packages/platform/src/chat/people.ts';

const hit = (id: string, over: Partial<UserHit> = {}): UserHit => ({
  id,
  ref: id,
  name: 'Omar Hejazi',
  handle: '',
  title: '',
  ...over,
});

test('one match is the person', () => {
  expect(pickUser('omar', [hit('U1')])).toEqual(['U1', '']);
});

test('of several the one the task is about is the person; two of them are not guessed', () => {
  const hits = [hit('U1'), hit('U2'), hit('U3')];
  expect(pickUser('Omar Hejazi', hits, ['U2'])).toEqual(['U2', '']);
  expect(pickUser('Omar Hejazi', hits, ['U9'])[0]).toBeNull();
  const [id, why] = pickUser('Omar Hejazi', hits, ['U1', 'U3']);
  expect(id).toBeNull();
  expect(why).toContain('matches 3 people');
  expect(why).toContain('U1');
  expect(why).toContain('U3');
  expect(why).not.toContain('U2'); // the task's own two are the ones to choose between
});

test('a refusal lists each match with its id, @handle and title, and at most five', () => {
  const [, why] = pickUser(
    'Omar Hejazi',
    [hit('U1', { handle: 'omar.h', title: 'Head of Ops' }), hit('U2', { handle: 'omar', title: 'Intern' }), hit('U3')],
    [],
  );
  expect(why).toBe(
    '"Omar Hejazi" matches 3 people: Omar Hejazi (U1, @omar.h, Head of Ops); Omar Hejazi (U2, @omar, Intern);' +
      ' Omar Hejazi (U3). Write the id of the one you mean as "to".',
  );
  const many = pickUser(
    'x',
    Array.from({ length: 8 }, (_, i) => hit(`U${i}`)),
    [],
  )[1];
  expect(many).toContain('and 3 more');
  expect(many).not.toContain('U5');
});

test('a refusal for several matches is told apart from one for nobody', () => {
  expect(isAmbiguous(pickUser('Omar', [hit('U1'), hit('U2')])[1])).toBe(true);
  expect(isAmbiguous('Nobody in Slack is called "Omar".')).toBe(false);
  expect(isAmbiguous('Nobody in your WhatsApp contacts is called "x matches 2 people: y".')).toBe(false);
});

test('a handle that is the name itself is not repeated, and no email is ever shown', () => {
  expect(describeHit(hit('U1', { name: 'Ali', handle: 'ali' }))).toBe('Ali (U1)');
  expect(describeHit({ ...hit('U1'), email: 'omar@acme.test' } as UserHit)).not.toContain('acme.test');
});
