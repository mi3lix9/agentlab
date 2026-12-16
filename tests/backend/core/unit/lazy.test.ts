import { expect, test } from 'bun:test';
import { lazy, registry } from '#backend/src/core/utils/lazy.ts';

test('a handle reads what was registered when it is used, and nothing before it is', () => {
  const host = registry<{ name: string; hello(): string }>('not started');
  const handle = lazy(host.use);
  expect(() => handle.name).toThrow('not started');
  host.register({
    name: 'a',
    hello() {
      return `hi ${this.name}`;
    },
  });
  expect(handle.name).toBe('a');
  expect(handle.hello()).toBe('hi a');
  host.register({ name: 'b', hello: () => 'b' });
  expect(handle.name).toBe('b');
  expect('hello' in handle).toBe(true);
});
