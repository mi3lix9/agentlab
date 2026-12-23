// The answers the hub sends inside the page: each is used once, by the read of its path, and only while the page opens.
import { afterEach, expect, test, vi } from 'vitest';
import { get } from '@/shared/api/client';
import { readFirst, takeFirst } from '@/shared/api/first';

const PATHS = ['/api/nav', '/api/agents'];

function sent(answers: Record<string, unknown>) {
  const script = document.createElement('script');
  script.type = 'application/json';
  script.id = 'hub-first';
  script.textContent = JSON.stringify(answers);
  document.head.append(script);
  readFirst();
}

afterEach(() => {
  for (const path of PATHS) takeFirst(path); // none left for the next test
});

test('a read takes its answer from the page once, then asks the hub', async () => {
  vi.spyOn(performance, 'now').mockReturnValue(100);
  const fetched = vi.fn<typeof fetch>(() => Promise.resolve(Response.json({ attention: 2 })));
  vi.stubGlobal('fetch', fetched);
  sent({ '/api/nav': { attention: 1 } });
  expect(document.querySelector('#hub-first')).toBeNull();
  await expect(get('/api/nav')).resolves.toEqual({ attention: 1 });
  expect(fetched).not.toHaveBeenCalled();
  await expect(get('/api/nav')).resolves.toEqual({ attention: 2 });
});

test('an answer not used while the page opened is old, and dropped', () => {
  const now = vi.spyOn(performance, 'now').mockReturnValue(100);
  sent({ '/api/agents': { agents: [] } });
  now.mockReturnValue(60_000);
  expect(takeFirst('/api/agents')).toBeUndefined();
  now.mockReturnValue(100);
  expect(takeFirst('/api/agents')).toBeUndefined();
});

test('a page without any asks for all', () => {
  readFirst();
  expect(takeFirst('/api/nav')).toBeUndefined();
});
