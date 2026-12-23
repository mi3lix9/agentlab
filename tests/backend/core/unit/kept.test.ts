// Kept answers: an answer a little old is given at once while a new one is read behind it, and whoever shows it is told
// only when the new one says something else.
import { expect, test } from 'bun:test';
import { KeptAnswers } from '#backend/src/core/utils/kept.ts';

// a source answered by hand, so nothing here waits for a clock
function source() {
  const asks: { answer: (v: number) => void; fail: () => void }[] = [];
  const read = () =>
    new Promise<number>((resolve, reject) => {
      asks.push({
        answer: resolve,
        fail: () => {
          reject(new Error('down'));
        },
      });
    });
  return { asks, read };
}

const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

test('one read answers every ask made meanwhile, and a fresh answer asks nobody', async () => {
  const kept = new KeptAnswers<number>({ freshMs: 60_000, keepMs: 60_000 });
  const { asks, read } = source();
  const both = Promise.all([kept.get('a', read), kept.get('a', read)]);
  asks[0]?.answer(1);
  expect(await both).toEqual([1, 1]);
  expect(await kept.get('a', read)).toBe(1);
  expect(asks.length).toBe(1);
  expect(kept.last('a')).toBe(1);
  expect(kept.last('b')).toBeUndefined();
});

test('an older answer is given at once; the change is told when the new one differs', async () => {
  const told: string[] = [];
  const kept = new KeptAnswers<number>({ freshMs: 0, keepMs: 60_000, changed: (key) => told.push(key) });
  const { asks, read } = source();
  const first = kept.get('a', read);
  asks[0]?.answer(1);
  await first;
  expect(told).toEqual([]); // whoever asked has it
  expect(await kept.get('a', read)).toBe(1);
  asks[1]?.answer(1);
  await settled();
  expect(told).toEqual([]); // it says the same
  expect(await kept.get('a', read)).toBe(1);
  asks[2]?.answer(2);
  await settled();
  expect(told).toEqual(['a']);
  expect(kept.last('a')).toBe(2);
});

test('a read behind it that fails is told, and the next ask says why', async () => {
  const told: string[] = [];
  const kept = new KeptAnswers<number>({ freshMs: 0, keepMs: 60_000, changed: (key) => told.push(key) });
  const { asks, read } = source();
  const first = kept.get('a', read);
  asks[0]?.answer(1);
  await first;
  expect(await kept.get('a', read)).toBe(1);
  asks[1]?.fail();
  await settled();
  expect(told).toEqual(['a']);
  const next = kept.get('a', read);
  asks[2]?.fail();
  expect(next).rejects.toThrow('down');
  await settled();
});

test('a forgotten answer is waited for, and the read from before the change is not kept', async () => {
  const kept = new KeptAnswers<number>({ freshMs: 60_000, keepMs: 60_000 });
  const { asks, read } = source();
  const old = kept.get('a', read);
  kept.forget('a'); // the change happens while it is read
  const now = kept.get('a', read);
  asks[1]?.answer(2);
  asks[0]?.answer(1);
  expect([await old, await now]).toEqual([1, 2]);
  expect(kept.last('a')).toBe(2);
});

test('an answer too old is waited for', async () => {
  const kept = new KeptAnswers<number>({ freshMs: 0, keepMs: 0 });
  const { asks, read } = source();
  const first = kept.get('a', read);
  asks[0]?.answer(1);
  await first;
  const second = kept.get('a', read);
  asks[1]?.answer(2);
  expect(await second).toBe(2);
});
