// How a chat route answers a T3 failure: by what its caller can do about it.
import { expect, test } from 'bun:test';
import { answerOf } from '#backend/src/features/chats/index.ts';

test('a T3 failure is a 409 when T3 refused, 502 when unreachable and 504 when it timed out', () => {
  expect(answerOf({ _tag: 'T3Refused', why: 'no such chat' })).toMatchObject({ status: 409, message: 'no such chat' });
  expect(answerOf({ _tag: 'T3Unreachable', why: 'connection refused' })).toMatchObject({ status: 502 });
  expect(answerOf({ _tag: 'T3Unreachable', why: 'the call to t3 timed out' })).toMatchObject({
    status: 504,
    message: 't3 timed out',
  });
  expect(answerOf({ _tag: 'T3Refused', why: 'x'.repeat(1000) }).message).toHaveLength(400);
});
